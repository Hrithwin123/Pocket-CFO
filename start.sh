#!/bin/bash

# Ensure we are in the script's directory
cd "$(dirname "$0")"

# Standard logs clean up
rm -f server.log tunnel.log

echo "=================================================="
echo "    Twilio WhatsApp Webhook Receiver Starter     "
echo "=================================================="
echo ""

# 1. Install dependencies if node_modules is missing
if [ ! -d "node_modules" ]; then
    echo "[*] node_modules not found. Installing dependencies..."
    npm install
    if [ $? -ne 0 ]; then
        echo "[!] Dependency installation failed. Exiting."
        exit 1
    fi
fi

# 2. Check if .env file exists
if [ ! -f ".env" ]; then
    echo "[*] Creating .env file from .env.example..."
    if [ -f ".env.example" ]; then
        cp .env.example .env
    else
        echo "PORT=3000" > .env
    fi
fi

# 2.5. Check database configuration and sync Prisma client
DATABASE_URL=$(grep -E "^DATABASE_URL=" .env | cut -d'=' -f2- | tr -d '"' | tr -d "'")
if [ -n "$DATABASE_URL" ] && [[ ! "$DATABASE_URL" == *"user:password"* ]]; then
    echo "[*] Database URL detected. Preparing Prisma database client..."
    
    # Run Prisma client generation
    npx prisma generate
    
    # Push the schema to the database (auto migration)
    echo "[*] Pushing schema migrations to database..."
    npx prisma db push --skip-generate
    
    if [ $? -eq 0 ]; then
        echo "[+] Database schema is synced."
    else
        echo "[!] Warning: Database schema sync failed. Falling back to in-memory mode."
    fi
else
    echo "[!] Warning: DATABASE_URL is not configured. Server will fall back to in-memory mode."
    npx prisma generate
fi

# Clean up background jobs on script exit
cleanup() {
    echo ""
    echo "[*] Stopping server and tunnel..."
    # Kill background jobs started by this shell session
    kill $(jobs -p) 2>/dev/null
    exit 0
}
trap cleanup SIGINT SIGTERM EXIT

# 3. Start the Express server in the background
echo "[*] Starting local Express server..."
npm run dev > server.log 2>&1 &
SERVER_PID=$!

# Wait for server to boot
sleep 2

# Check if the server is actually running
if ! kill -0 $SERVER_PID 2>/dev/null; then
    echo "[!] Error: Express server failed to start. Logs:"
    cat server.log
    exit 1
fi
echo "[+] Local server running on port 3000."

# 4. Start Tunnel
echo "[*] Starting public tunnel..."

# We try Cloudflare Tunnel first because it is highly stable and has no warning pages
npx -y cloudflared tunnel --url http://localhost:3000 > tunnel.log 2>&1 &
TUNNEL_PID=$!

# Wait for Cloudflare tunnel link to generate (up to 15 seconds)
echo "[*] Waiting for Cloudflare Tunnel to establish connection..."
for i in {1..15}; do
    TUNNEL_URL=$(grep -oE 'https://[a-zA-Z0-9.-]+\.trycloudflare\.com' tunnel.log | head -n 1)
    if [ -n "$TUNNEL_URL" ]; then
        break
    fi
    sleep 1
done

# Fallback to localtunnel if cloudflared fails to start
if [ -z "$TUNNEL_URL" ]; then
    echo "[!] Cloudflare Tunnel failed or timed out. Falling back to localtunnel..."
    kill $TUNNEL_PID 2>/dev/null
    
    npx localtunnel --port 3000 > tunnel.log 2>&1 &
    TUNNEL_PID=$!
    
    # Wait for localtunnel link to generate (up to 10 seconds)
    echo "[*] Waiting for localtunnel connection..."
    for i in {1..10}; do
        TUNNEL_URL=$(grep -o 'https://[^ ]*' tunnel.log | head -n 1)
        if [ -n "$TUNNEL_URL" ]; then
            break
        fi
        sleep 1
    done
fi

if [ -z "$TUNNEL_URL" ]; then
    echo "[!] Failed to establish tunnel. Check tunnel.log for error details."
    cat tunnel.log
    exit 1
fi

# Print final instructions
echo ""
echo "=================================================="
echo " SUCCESS: Webhook Tunnel Established!"
echo "=================================================="
echo " Configure your webhook in Twilio Console:"
echo ""
echo "   Webhook URL:  $TUNNEL_URL/webhook"
echo "   HTTP Method:  POST"
echo "=================================================="
echo " Listening for Twilio WhatsApp events below..."
echo " (Press Ctrl+C to close server and tunnel)"
echo "--------------------------------------------------"
echo ""

# 5. Tail the server log in the foreground to show incoming messages
tail -f server.log
