import express, { Request, Response } from 'express';
import dotenv from 'dotenv';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import Groq from 'groq-sdk';
import { v2 as cloudinary } from 'cloudinary';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

// Initialize Prisma
let prisma: PrismaClient | null = null;
const isDbConfigured = process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('user:password');

if (isDbConfigured) {
  try {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const adapter = new PrismaPg(pool);
    prisma = new PrismaClient({ adapter });
    console.log('[+] Prisma Client initialized with PostgreSQL driver adapter.');
  } catch (err) {
    console.error('[!] Failed to initialize Prisma Client:', err);
  }
} else {
  console.warn('[!] Database not configured (DATABASE_URL is default/missing). Using temporary in-memory database.');
}

// Initialize Groq SDK
let groq: Groq | null = null;
const isGroqConfigured = process.env.GROQ_API_KEY && 
  !process.env.GROQ_API_KEY.includes('your_groq_api_key') && 
  process.env.GROQ_API_KEY !== '';

if (isGroqConfigured) {
  try {
    groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
    console.log('[+] Groq API Client initialized successfully.');
  } catch (err) {
    console.error('[!] Failed to initialize Groq API:', err);
  }
} else {
  console.warn('[!] Groq API Key is default or missing. Running in Mock/Dry-Run mode.');
}

// Initialize Cloudinary if configured
const isCloudinaryConfigured = process.env.CLOUDINARY_URL && 
  process.env.CLOUDINARY_URL !== '' && 
  !process.env.CLOUDINARY_URL.includes('api_key');

if (isCloudinaryConfigured) {
  try {
    const urlStr = process.env.CLOUDINARY_URL || '';
    const match = urlStr.match(/cloudinary:\/\/([^:]+):([^@]+)@(.+)/);
    if (match) {
      const [, apiKey, apiSecret, cloudName] = match;
      cloudinary.config({
        cloud_name: cloudName,
        api_key: apiKey,
        api_secret: apiSecret,
        secure: true
      });
      console.log('[+] Cloudinary storage configured successfully.');
    } else {
      console.warn('[!] Cloudinary URL format is invalid. Falling back to local file hosting.');
    }
  } catch (err) {
    console.error('[!] Failed to initialize Cloudinary:', err);
  }
} else {
  console.log('[!] Cloudinary URL not found. Falling back to local file hosting.');
}

// Setup static files directory for generated images
const publicDir = path.join(__dirname, '../public');
const imagesDir = path.join(publicDir, 'images');
if (!fs.existsSync(imagesDir)) {
  fs.mkdirSync(imagesDir, { recursive: true });
}
app.use('/images', express.static(imagesDir));

// In-Memory Database Fallback
interface InMemoryTransaction {
  id: string;
  fromNumber: string;
  amount: number;
  type: string;
  description: string;
  quantity: number;
  rawMessage?: string;
  createdAt: Date;
}
interface InMemoryMessageLog {
  id: string;
  fromNumber: string;
  role: string;
  content: string;
  createdAt: Date;
}
interface InMemoryMerchant {
  fromNumber: string;
  preferredLanguage: string;
  name?: string;
  shopName?: string;
  businessType?: string;
  currency: string;
  createdAt: Date;
}
interface InMemoryAuditLog {
  id: string;
  transactionId: string;
  fromNumber: string;
  action: string;
  oldAmount: number;
  oldType: string;
  oldDescription: string;
  oldQuantity: number;
  createdAt: Date;
}
interface InMemoryMerchantDetail {
  id: string;
  fromNumber: string;
  key: string;
  value: string;
  createdAt: Date;
  updatedAt: Date;
}

interface GeneratedAsset {
  id: string;
  url: string;
  prompt: string;
  createdAt: Date;
}

const inMemoryDb: InMemoryTransaction[] = [];
const inMemoryMsgLogs: InMemoryMessageLog[] = [];
const mockMerchants: { [key: string]: InMemoryMerchant } = {};
const inMemoryAuditLogs: InMemoryAuditLog[] = [];
const inMemoryMerchantDetails: InMemoryMerchantDetail[] = [];
const inMemoryAssets: GeneratedAsset[] = [];

// Middleware
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// JSON schema for intent classification and transaction parsing
const classificationSchema = {
  type: "OBJECT",
  properties: {
    intent: {
      type: "STRING",
      enum: ["chat", "log_transaction", "update_transaction", "delete_transaction", "update_profile", "query_summary", "generate_image"],
      description: "Identify user intent: log a transaction ('log_transaction'), edit/alter entries ('update_transaction'), delete entries ('delete_transaction'), save profile details ('update_profile'), query stats ('query_summary'), casual conversation ('chat'), or design/create a menu or pamphlet ('generate_image')."
    },
    chatResponse: {
      type: "STRING",
      description: "Direct contextual reply. Confirm what was updated/deleted/saved/designed, or chat naturally. Keep empty for query_summary."
    },
    languageChange: {
      type: "STRING",
      description: "New requested speaking language (e.g. 'Kannada', 'Hindi', 'English') if explicitly changed. Otherwise empty."
    },
    targetTransactionId: {
      type: "STRING",
      description: "The UUID of the transaction to alter or delete (must match one of the UUIDs from the 'Recent Transactions' context list). Keep empty if not altering/deleting a single specific transaction."
    },
    targetFilters: {
      type: "OBJECT",
      properties: {
        description: { type: "STRING", description: "Filter matching items by name/description keyword (e.g. 'pani puri', 'samosa') to alter or delete in bulk. Keep null if not filtering by name." },
        type: { type: "STRING", enum: ["INCOME", "EXPENSE"], description: "Filter by transaction type to alter or delete in bulk." },
        all: { type: "BOOLEAN", description: "Set to true if matching ALL transactions for this merchant. Default false." }
      }
    },
    transaction: {
      type: "OBJECT",
      properties: {
        amount: { type: "NUMBER", description: "Monetary value." },
        type: { type: "STRING", enum: ["INCOME", "EXPENSE"], description: "INCOME (earnings/sales) or EXPENSE (costs)." },
        description: { type: "STRING", description: "Item description (e.g. 'sugar', '10 plates pani puri')." },
        quantity: { type: "INTEGER", description: "Item quantity." }
      },
      required: ["amount", "type", "description"]
    },
    profile: {
      type: "OBJECT",
      properties: {
        name: { type: "STRING", description: "Merchant/shopkeeper's personal name." },
        shopName: { type: "STRING", description: "Name of their shop/business." },
        businessType: { type: "STRING", description: "Type of business (e.g., 'pani puri vendor', 'kirana store')." }
      }
    },
    profileDetails: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          key: { type: "STRING", description: "The camelCase key name (e.g. 'wifeName', 'deliveryBoyName', 'shopAnniversary')." },
          value: { type: "STRING", description: "The extracted value." }
        },
        required: ["key", "value"]
      },
      description: "Extract any personal or business facts shared by the user about themselves, their family, or their business. Keys must be camelCase."
    },
    imagePrompt: {
      type: "STRING",
      description: "Detailed prompt describing a menu, pamphlet, or poster to design. Include shopkeeper details, shop name, item lists with prices, and overall aesthetic. Keep empty if not generating an image."
    }
  },
  required: ["intent", "chatResponse"]
};

// GET /preview/:id - Renders generated menus and pamphlets
app.get('/preview/:id', (req: Request, res: Response) => {
  const assetId = req.params.id;
  const asset = inMemoryAssets.find(a => a.id === assetId);
  if (!asset) {
    return res.status(404).send('Preview not found');
  }
  
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>PocketCFO - Preview Design</title>
      <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;600;800&display=swap" rel="stylesheet">
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
          font-family: 'Outfit', sans-serif;
          background: radial-gradient(circle at top right, #1f1235, #0f0a1c);
          color: #ffffff;
          min-height: 100vh;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 20px;
        }
        .card {
          background: rgba(255, 255, 255, 0.03);
          backdrop-filter: blur(16px);
          border: 1px solid rgba(255, 255, 255, 0.08);
          border-radius: 24px;
          padding: 30px;
          width: 100%;
          max-width: 600px;
          box-shadow: 0 20px 50px rgba(0, 0, 0, 0.4);
          text-align: center;
        }
        h1 {
          font-size: 2rem;
          font-weight: 800;
          margin-bottom: 8px;
          background: linear-gradient(135deg, #a78bfa, #ec4899);
          -webkit-background-clip: text;
          -webkit-text-fill-color: transparent;
        }
        p.tagline { font-size: 0.95rem; color: rgba(255, 255, 255, 0.5); margin-bottom: 24px; }
        .image-container {
          border-radius: 16px;
          overflow: hidden;
          border: 1px solid rgba(255, 255, 255, 0.1);
          margin-bottom: 24px;
        }
        .image-container img { width: 100%; height: auto; display: block; }
        .btn {
          display: inline-block;
          background: linear-gradient(135deg, #6366f1, #a855f7);
          color: #ffffff;
          text-decoration: none;
          padding: 14px 28px;
          border-radius: 12px;
          font-weight: 600;
        }
        .prompt-box {
          margin-top: 24px;
          background: rgba(255, 255, 255, 0.02);
          padding: 16px;
          border-radius: 12px;
          border: 1px solid rgba(255, 255, 255, 0.04);
          font-size: 0.85rem;
          color: rgba(255, 255, 255, 0.6);
          text-align: left;
        }
      </style>
    </head>
    <body>
      <div class="card">
        <h1>PocketCFO Design Studio</h1>
        <p class="tagline">Your generated design is ready!</p>
        <div class="image-container">
          <img src="${asset.url}" alt="Generated Pamphlet / Menu">
        </div>
        <a href="${asset.url}" download="pocketcfo_${asset.id}.png" target="_blank" class="btn">Download Design</a>
        <div class="prompt-box">
          <strong>Design Prompt:</strong><br>${asset.prompt}
        </div>
      </div>
    </body>
    </html>
  `);
});

// GET /webhook - Simple status check
app.get('/webhook', (req: Request, res: Response) => {
  res.status(200).send('Twilio WhatsApp Webhook server is running.');
});

// POST /webhook - Receiver endpoint for Twilio
app.post('/webhook', async (req: Request, res: Response) => {
  const payload = req.body;
  const fromNumber = payload.From || 'unknown';
  const userMessage = payload.Body || '';

  console.log(`\nIncoming Webhook Request from ${fromNumber}:`);
  console.dir(payload, { depth: null });

  let replyText = "Sorry, I am currently having trouble processing that request.";

  try {
    // 1. Retrieve or create Merchant profile
    let merchantInfo = { name: "Merchant", shopName: "your shop", businessType: "micro-business", preferredLanguage: "English" };
    if (prisma) {
      let dbMerchant = await prisma.merchant.findUnique({ where: { fromNumber } });
      if (!dbMerchant) {
        dbMerchant = await prisma.merchant.create({
          data: { fromNumber, preferredLanguage: "English" }
        });
      }
      merchantInfo = {
        name: dbMerchant.name || "Merchant",
        shopName: dbMerchant.shopName || "your shop",
        businessType: dbMerchant.businessType || "micro-business",
        preferredLanguage: dbMerchant.preferredLanguage
      };
    } else {
      if (!mockMerchants[fromNumber]) {
        mockMerchants[fromNumber] = {
          fromNumber,
          preferredLanguage: "English",
          currency: "Rs",
          createdAt: new Date()
        };
      }
      const m = mockMerchants[fromNumber];
      merchantInfo = {
        name: m.name || "Merchant",
        shopName: m.shopName || "your shop",
        businessType: m.businessType || "micro-business",
        preferredLanguage: m.preferredLanguage
      };
    }
    const preferredLanguage = merchantInfo.preferredLanguage;
    console.log(`[Merchant Preference] ${fromNumber} preferred language: ${preferredLanguage}`);

    // 2. Fetch other saved facts/details about the merchant
    let merchantDetailsList: any[] = [];
    if (prisma) {
      merchantDetailsList = await prisma.merchantDetail.findMany({ where: { fromNumber } });
    } else {
      merchantDetailsList = inMemoryMerchantDetails.filter(d => d.fromNumber === fromNumber);
    }
    const merchantDetailsContext = merchantDetailsList
      .map(d => `- ${d.key}: ${d.value}`)
      .join('\n');

    // 3. Fetch recent transactions context (last 5 records) to allow LLM to reference IDs
    let recentTransactions = [];
    if (prisma) {
      recentTransactions = await prisma.transaction.findMany({
        where: { fromNumber },
        orderBy: { createdAt: 'desc' },
        take: 5
      });
    } else {
      recentTransactions = inMemoryDb.filter(t => t.fromNumber === fromNumber).slice(-5).reverse();
    }

    const txHistoryContext = recentTransactions
      .map(t => `- ID: ${t.id} | Date: ${t.createdAt.toISOString()} | Type: ${t.type} | Amount: ${t.amount} | Description: ${t.description} | Qty: ${t.quantity}`)
      .join('\n');

    // 4. Fetch past conversation history (last 10 turns)
    let chatHistory = [];
    if (prisma) {
      chatHistory = await prisma.messageLog.findMany({
        where: { fromNumber },
        orderBy: { createdAt: 'desc' },
        take: 10
      });
      chatHistory.reverse(); // Put back in oldest-to-newest order for LLM context
    } else {
      chatHistory = inMemoryMsgLogs.filter(m => m.fromNumber === fromNumber).slice(-10);
    }

    const historyContext = chatHistory
      .map(m => `${m.role === 'user' ? 'User' : 'PocketCFO'}: ${m.content}`)
      .join('\n');

    // 5. Log user's incoming message to DB
    if (prisma) {
      await prisma.messageLog.create({
        data: { fromNumber, role: 'user', content: userMessage }
      });
    } else {
      inMemoryMsgLogs.push({
        id: Math.random().toString(),
        fromNumber,
        role: 'user',
        content: userMessage,
        createdAt: new Date()
      });
    }

    if (!isGroqConfigured) {
      // Mock flow for testing when API key is missing
      replyText = handleMockFlow(userMessage, fromNumber);
    } else {
      // 6. LLM Step 1: Classify intent and extract structured data
      const systemInstruction = 
        `Your name is PocketCFO. You are a friendly business assistant helping micro-entrepreneurs track their business transactions. ` +
        `Current Merchant Details: Name is ${merchantInfo.name}, Shop is ${merchantInfo.shopName}, Business Type is ${merchantInfo.businessType}. ` +
        `Other Saved Facts About Merchant:\n${merchantDetailsContext}\n\n` +
        `IMPORTANT: You must respond to the user in ${preferredLanguage} ONLY. ` +
        `If the user's preferred language is English, reply in English. ` +
        `If the user's preferred language is Kannada, reply in Kannada only, using the Kannada script/characters (ಕನ್ನಡ ಲಿಪಿ). ` +
        `If the user's preferred language is Hindi, reply in Hindi only, using Devnagari script (देवनागरी). ` +
        `Only change the speaking language when the user explicitly asks you to speak or reply in a specific language. ` +
        `If they ask to change the language, acknowledge the change in the new requested language, and fill the 'languageChange' field. ` +
        `CAPABILITIES:\n` +
        `1. Logging: To log a transaction, set intent='log_transaction' and fill 'transaction' details.\n` +
        `2. Updating: Set intent='update_transaction'. If updating a single specific item from the list, set 'targetTransactionId'. If updating multiple items in bulk (e.g. "change all my samosa entries to 50 Rs" or "change all income to 80 Rs"), leave 'targetTransactionId' empty and fill 'targetFilters' (e.g. description="samosa", type="INCOME"). Provide new values in the 'transaction' object.\n` +
        `3. Deleting: Set intent='delete_transaction'. If deleting a single specific item, set 'targetTransactionId'. If deleting multiple items in bulk (e.g. "delete all samosa entries" or "delete everything"), leave 'targetTransactionId' empty and fill 'targetFilters' (e.g. description="samosa", or set all=true to delete everything).\n` +
        `4. Profile updates: Set intent='update_profile' and fill 'profile'.\n` +
        `5. Dynamic Metadata updates: If the user shares ANY personal or business details about themselves, their family, or their shop (e.g. "my wife's name is Sunita", "I anniversary on December 5", "my delivery boy is John"), extract it as key-value pairs into the 'profileDetails' array. Keys must be standardized lowercase camelCase (e.g. 'wifeName', 'deliveryBoy', 'anniversary').\n` +
        `6. Image Generation: If the user asks you to make/create/generate a menu, pamphlet, poster, or marketing design, set intent='generate_image'. Write a highly optimized graphic design prompt in the 'imagePrompt' field. Follow these rules for maximum text clarity in the generated image:\n` +
        `   - Specify a clean, structured vertical layout (e.g. 'A professional graphic design poster/menu template').\n` +
        `   - Include explicit text content wrapped inside double quotation marks (e.g. 'with big bold readable title text "Harshith\'s Cafe"' or 'item list containing "Samosa - 30 Rs" and "Onion Samosa - 45 Rs"').\n` +
        `   - Mandate high-contrast, clean typography, large readable lettering, sans-serif fonts, and no blurry text.\n` +
        `   - Avoid cluttered backgrounds; specify flat design vector elements, clean margins, and bright lighting.\n` +
        `   - Do not request realistic human faces or chaotic textures; keep it clean and readable.\n` +
        `RESPONSE FORMAT: You must return ONLY a valid JSON object matching the following structure:\n` +
        `{\n` +
        `  "intent": "chat" | "log_transaction" | "update_transaction" | "delete_transaction" | "update_profile" | "query_summary" | "generate_image",\n` +
        `  "chatResponse": "Direct friendly reply in the requested language confirming the update/delete/save/design action",\n` +
        `  "languageChange": "Name of language" | null,\n` +
        `  "targetTransactionId": "UUID" | null,\n` +
        `  "targetFilters": { "description": "string" | null, "type": "INCOME" | "EXPENSE" | null, "all": boolean } | null,\n` +
        `  "transaction": { "amount": number, "type": "INCOME"|"EXPENSE", "description": "string", "quantity": number } | null,\n` +
        `  "profile": { "name": "string"|"null", "shopName": "string"|"null", "businessType": "string"|"null" } | null,\n` +
        `  "profileDetails": [ { "key": "string", "value": "string" } ] | null,\n` +
        `  "imagePrompt": "string" | null\n` +
        `}`;

      const contents = 
        `Recent Conversation History:\n` +
        `----------\n${historyContext}\n----------\n\n` +
        `Recent Transactions List (use these UUIDs for updates/deletions):\n` +
        `----------\n${txHistoryContext}\n----------\n\n` +
        `User Message: "${userMessage}"`;

      const result = await groq!.chat.completions.create({
        model: 'llama-3.3-70b-versatile',
        messages: [
          { role: 'system', content: systemInstruction },
          { role: 'user', content: contents }
        ],
        response_format: { type: 'json_object' }
      });

      const rawText = result.choices[0].message.content || '{}';
      const parsedResponse = JSON.parse(rawText);
      console.log('Groq Classification Response:', parsedResponse);

      const intent = parsedResponse.intent;

      // Handle language change preference update
      if (parsedResponse.languageChange && typeof parsedResponse.languageChange === 'string') {
        const newLanguage = parsedResponse.languageChange.trim();
        if (prisma) {
          await prisma.merchant.update({
            where: { fromNumber },
            data: { preferredLanguage: newLanguage }
          });
        } else {
          const m = mockMerchants[fromNumber];
          if (m) m.preferredLanguage = newLanguage;
        }
        console.log(`[Language Change] Saved preferred language for ${fromNumber} as: ${newLanguage}`);
      }

      // Handle dynamic profile/metadata details updates
      if (parsedResponse.profileDetails && Array.isArray(parsedResponse.profileDetails)) {
        for (const detail of parsedResponse.profileDetails) {
          if (!detail || !detail.key || !detail.value) continue;
          const key = String(detail.key).trim();
          const value = String(detail.value).trim();
          if (key && value) {
            if (prisma) {
              await prisma.merchantDetail.upsert({
                where: {
                  fromNumber_key: { fromNumber, key }
                },
                update: { value },
                create: { fromNumber, key, value }
              });
              if (key === 'name' || key === 'shopName' || key === 'businessType') {
                await prisma.merchant.update({
                  where: { fromNumber },
                  data: { [key]: value }
                });
              }
            } else {
              const existing = inMemoryMerchantDetails.find(d => d.fromNumber === fromNumber && d.key === key);
              if (existing) {
                existing.value = value;
                existing.updatedAt = new Date();
              } else {
                inMemoryMerchantDetails.push({
                  id: Math.random().toString(),
                  fromNumber,
                  key,
                  value,
                  createdAt: new Date(),
                  updatedAt: new Date()
                });
              }
              const m = mockMerchants[fromNumber];
              if (m && (key === 'name' || key === 'shopName' || key === 'businessType')) {
                (m as any)[key] = value;
              }
            }
            console.log(`[+] Saved Merchant Detail: ${key} = ${value}`);
          }
        }
      }
      
      if (intent === 'log_transaction' && parsedResponse.transaction) {
        // Save new transaction
        const txData = parsedResponse.transaction;
        if (prisma) {
          await prisma.transaction.create({
            data: {
              fromNumber,
              amount: txData.amount,
              type: txData.type,
              description: txData.description,
              quantity: txData.quantity || 1,
              rawMessage: userMessage
            }
          });
        } else {
          inMemoryDb.push({
            id: Math.random().toString(),
            fromNumber,
            amount: txData.amount,
            type: txData.type,
            description: txData.description,
            quantity: txData.quantity || 1,
            rawMessage: userMessage,
            createdAt: new Date()
          });
        }

        console.log(`\n[+] Logged Transaction for ${fromNumber}: ${txData.amount} Rs | ${txData.description}`);
        replyText = parsedResponse.chatResponse;

      } else if (intent === 'update_transaction' && parsedResponse.transaction) {
        // Alter existing transaction(s)
        const txId = parsedResponse.targetTransactionId;
        const txFilters = parsedResponse.targetFilters;
        const txData = parsedResponse.transaction;

        let targets: any[] = [];
        if (txId) {
          // Single specific transaction
          let originalTx: any = null;
          if (prisma) {
            originalTx = await prisma.transaction.findUnique({ where: { id: txId } });
          } else {
            originalTx = inMemoryDb.find(t => t.id === txId);
          }
          if (originalTx) targets.push(originalTx);
        } else if (txFilters) {
          // Bulk filter match
          if (prisma) {
            targets = await prisma.transaction.findMany({
              where: {
                fromNumber,
                type: txFilters.type || undefined,
                description: txFilters.all ? undefined : (txFilters.description ? { contains: txFilters.description, mode: 'insensitive' } : undefined)
              }
            });
          } else {
            targets = inMemoryDb.filter(t => {
              if (t.fromNumber !== fromNumber) return false;
              if (!txFilters.all) {
                if (txFilters.type && t.type !== txFilters.type) return false;
                if (txFilters.description && !t.description.toLowerCase().includes(txFilters.description.toLowerCase())) return false;
              }
              return true;
            });
          }
        }

        if (targets.length > 0) {
          // Log audits and perform updates
          for (const orig of targets) {
            if (prisma) {
              await prisma.auditLog.create({
                data: {
                  transactionId: orig.id,
                  fromNumber,
                  action: 'UPDATE',
                  oldAmount: orig.amount,
                  oldType: orig.type,
                  oldDescription: orig.description,
                  oldQuantity: orig.quantity
                }
              });

              await prisma.transaction.update({
                where: { id: orig.id },
                data: {
                  amount: txData.amount || undefined,
                  type: txData.type || undefined,
                  description: txData.description || undefined,
                  quantity: txData.quantity || undefined
                }
              });
            } else {
              inMemoryAuditLogs.push({
                id: Math.random().toString(),
                transactionId: orig.id,
                fromNumber,
                action: 'UPDATE',
                oldAmount: orig.amount,
                oldType: orig.type,
                oldDescription: orig.description,
                oldQuantity: orig.quantity,
                createdAt: new Date()
              });

              if (txData.amount !== undefined) orig.amount = txData.amount;
              if (txData.type !== undefined) orig.type = txData.type;
              if (txData.description !== undefined) orig.description = txData.description;
              if (txData.quantity !== undefined) orig.quantity = txData.quantity;
            }
          }
          console.log(`\n[+] Bulk Updated ${targets.length} transactions for ${fromNumber}. (Audit log saved)`);
          replyText = parsedResponse.chatResponse;
        } else {
          replyText = preferredLanguage === 'Kannada'
            ? 'ಕ್ಷಮಿಸಿ, ಹೊಂದಾಣಿಕೆಯಾಗುವ ಯಾವುದೇ ವಹಿವಾಟುಗಳು ಪತ್ತೆಯಾಗಿಲ್ಲ.'
            : preferredLanguage === 'Hindi'
            ? 'क्षमा करें, कोई मिलान लेन-देन नहीं मिला।'
            : 'Sorry, I could not find any matching transactions to update.';
        }

      } else if (intent === 'delete_transaction') {
        // Delete existing transaction(s)
        const txId = parsedResponse.targetTransactionId;
        const txFilters = parsedResponse.targetFilters;

        let targets: any[] = [];
        if (txId) {
          // Single specific transaction
          let originalTx: any = null;
          if (prisma) {
            originalTx = await prisma.transaction.findUnique({ where: { id: txId } });
          } else {
            originalTx = inMemoryDb.find(t => t.id === txId);
          }
          if (originalTx) targets.push(originalTx);
        } else if (txFilters) {
          // Bulk filter match
          if (prisma) {
            targets = await prisma.transaction.findMany({
              where: {
                fromNumber,
                type: txFilters.type || undefined,
                description: txFilters.all ? undefined : (txFilters.description ? { contains: txFilters.description, mode: 'insensitive' } : undefined)
              }
            });
          } else {
            targets = inMemoryDb.filter(t => {
              if (t.fromNumber !== fromNumber) return false;
              if (!txFilters.all) {
                if (txFilters.type && t.type !== txFilters.type) return false;
                if (txFilters.description && !t.description.toLowerCase().includes(txFilters.description.toLowerCase())) return false;
              }
              return true;
            });
          }
        }

        if (targets.length > 0) {
          // Log audits and perform deletions
          for (const orig of targets) {
            if (prisma) {
              await prisma.auditLog.create({
                data: {
                  transactionId: orig.id,
                  fromNumber,
                  action: 'DELETE',
                  oldAmount: orig.amount,
                  oldType: orig.type,
                  oldDescription: orig.description,
                  oldQuantity: orig.quantity
                }
              });

              await prisma.transaction.delete({ where: { id: orig.id } });
            } else {
              inMemoryAuditLogs.push({
                id: Math.random().toString(),
                transactionId: orig.id,
                fromNumber,
                action: 'DELETE',
                oldAmount: orig.amount,
                oldType: orig.type,
                oldDescription: orig.description,
                oldQuantity: orig.quantity,
                createdAt: new Date()
              });

              const idx = inMemoryDb.findIndex(t => t.id === orig.id);
              if (idx !== -1) inMemoryDb.splice(idx, 1);
            }
          }
          console.log(`\n[-] Bulk Deleted ${targets.length} transactions for ${fromNumber}. (Audit log saved)`);
          replyText = parsedResponse.chatResponse;
        } else {
          replyText = preferredLanguage === 'Kannada'
            ? 'ಕ್ಷಮಿಸಿ, ಹೊಂದಾಣಿಕೆಯಾಗುವ ಯಾವುದೇ ವಹಿವಾಟುಗಳು ಪತ್ತೆಯಾಗಿಲ್ಲ.'
            : preferredLanguage === 'Hindi'
            ? 'क्षमा करें, कोई मिलान लेन-देन नहीं मिला।'
            : 'Sorry, I could not find any matching transactions to delete.';
        }

      } else if (intent === 'update_profile' && parsedResponse.profile) {
        // Update merchant profile
        const prof = parsedResponse.profile;
        if (prisma) {
          await prisma.merchant.update({
            where: { fromNumber },
            data: {
              name: prof.name || undefined,
              shopName: prof.shopName || undefined,
              businessType: prof.businessType || undefined
            }
          });
        } else {
          const m = mockMerchants[fromNumber];
          if (m) {
            if (prof.name) m.name = prof.name;
            if (prof.shopName) m.shopName = prof.shopName;
            if (prof.businessType) m.businessType = prof.businessType;
          }
        }
        console.log(`[+] Profile updated for ${fromNumber}: Name=${prof.name}, Shop=${prof.shopName}`);
        replyText = parsedResponse.chatResponse;

      } else if (intent === 'query_summary') {
        // Fetch all transactions for this user
        let userTransactions: any[] = [];
        if (prisma) {
          userTransactions = await prisma.transaction.findMany({
            where: { fromNumber },
            orderBy: { createdAt: 'desc' }
          });
        } else {
          userTransactions = inMemoryDb.filter(t => t.fromNumber === fromNumber);
        }

        console.log(`[+] Retreived ${userTransactions.length} transactions for ${fromNumber}`);

        // 2. LLM Step 2: Synthesize answer using database records
        const synthesisSystemInstruction = 
          `Your name is PocketCFO. You are an intelligent business analyst assistant for micro-entrepreneurs. ` +
          `Calculate statistics (like totals, profits, averages) from the transaction history ` +
          `to answer their business queries. Keep the reply short and friendly. ` +
          `IMPORTANT: You must respond in ${preferredLanguage} ONLY, using its native script (e.g. Kannada characters for Kannada, Devnagari for Hindi).`;

        const synthesisContents = 
          `Below is the recent chat history between you and the user:\n` +
          `----------\n${historyContext}\n----------\n\n` +
          `User Question: "${userMessage}"\n\n` +
          `Here is all their business transaction history:\n` +
          `${JSON.stringify(userTransactions, null, 2)}`;

        const synthesisResult = await groq!.chat.completions.create({
          model: 'llama-3.3-70b-versatile',
          messages: [
            { role: 'system', content: synthesisSystemInstruction },
            { role: 'user', content: synthesisContents }
          ]
        });

        replyText = synthesisResult.choices[0].message.content || '';

      } else if (intent === 'generate_image' && parsedResponse.imagePrompt) {
        // Trigger Image Generation Pipeline
        const prompt = parsedResponse.imagePrompt;
        console.log(`[Design Studio] Triggering design generation with prompt: "${prompt}"`);

        try {
          const pollinationsUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&nologo=true&model=flux`;
          const fetchRes = await fetch(pollinationsUrl);
          
          if (!fetchRes.ok) {
            throw new Error(`Pollinations API returned status: ${fetchRes.status}`);
          }
          
          const arrayBuffer = await fetchRes.arrayBuffer();
          const buffer = Buffer.from(arrayBuffer);
          const assetId = crypto.randomUUID();
          
          let imageUrl = "";
          
          if (isCloudinaryConfigured) {
            // Upload to Cloudinary
            const uploadRes = await new Promise<any>((resolve, reject) => {
              cloudinary.uploader.upload_stream(
                { folder: "pocketcfo_designs" },
                (error, result) => {
                  if (error) reject(error);
                  else resolve(result);
                }
              ).end(buffer);
            });
            imageUrl = uploadRes.secure_url;
            console.log(`[Cloudinary] Successfully uploaded design to: ${imageUrl}`);
          } else {
            // Save locally
            const filename = `design_${assetId}.png`;
            const filepath = path.join(imagesDir, filename);
            fs.writeFileSync(filepath, buffer);
            imageUrl = `${req.protocol}://${req.get('host')}/images/${filename}`;
            console.log(`[Local Host] Successfully saved design locally to: ${filepath}`);
          }

          // Register design asset
          inMemoryAssets.push({
            id: assetId,
            url: imageUrl,
            prompt,
            createdAt: new Date()
          });

          // Generate preview link
          const previewUrl = `${req.protocol}://${req.get('host')}/preview/${assetId}`;
          console.log(`[Preview URL] ${previewUrl}`);

          replyText = preferredLanguage === 'Kannada'
            ? `ನಿಮ್ಮ ವಿನ್ಯಾಸ ಸಿದ್ಧವಾಗಿದೆ! ಇಲ್ಲಿ ವೀಕ್ಷಿಸಿ ಮತ್ತು ಡೌನ್‌ಲೋಡ್ ಮಾಡಿ: ${previewUrl}`
            : preferredLanguage === 'Hindi'
            ? `आपका डिज़ाइन तैयार है! यहाँ देखें और डाउनलोड करें: ${previewUrl}`
            : `I have designed your menu/pamphlet! You can view and download it here: ${previewUrl}`;

        } catch (genErr) {
          console.error('[!] Failed to generate image:', genErr);
          replyText = preferredLanguage === 'Kannada'
            ? 'ವಿನ್ಯಾಸ ರಚನೆಯಲ್ಲಿ ದೋಷ ಕಂಡುಬಂದಿದೆ. ದಯವಿಟ್ಟು ಮತ್ತೊಮ್ಮೆ ಪ್ರಯತ್ನಿಸಿ.'
            : preferredLanguage === 'Hindi'
            ? 'डिज़ाइन बनाने में विफलता हुई। कृपया पुनः प्रयास करें।'
            : 'Sorry, I hit a snag while generating your design. Please try again.';
        }

      } else {
        // Casual chat
        replyText = parsedResponse.chatResponse;
      }
    }

    // 6. Log model's response to DB
    if (prisma) {
      await prisma.messageLog.create({
        data: { fromNumber, role: 'assistant', content: replyText }
      });
    } else {
      inMemoryMsgLogs.push({
        id: Math.random().toString(),
        fromNumber,
        role: 'assistant',
        content: replyText,
        createdAt: new Date()
      });
    }

  } catch (err) {
    console.error('[!] Error processing webhook:', err);
    replyText = "Oops! Something went wrong while parsing the data. Please try again.";
  }

  // Log final outgoing message
  console.log(`[Response] Outgoing Reply: "${replyText}"`);

  // Return TwiML response back to Twilio
  res.header('Content-Type', 'text/xml');
  res.status(200).send(`<Response><Message><![CDATA[${replyText}]]></Message></Response>`);
});

// Helper for Mock Flow (when Groq key is missing)
function handleMockFlow(message: string, from: string): string {
  const msgLower = message.toLowerCase();
  
  if (msgLower.includes('sell') || msgLower.includes('sold') || msgLower.includes('rs') || msgLower.includes('spent') || msgLower.includes('buy')) {
    // Mock save transaction
    const amount = msgLower.match(/\d+/)?.[0] || '100';
    inMemoryDb.push({
      id: Math.random().toString(),
      fromNumber: from,
      amount: parseFloat(amount),
      type: msgLower.includes('buy') || msgLower.includes('spent') ? 'EXPENSE' : 'INCOME',
      description: 'Mock transaction',
      quantity: 1,
      rawMessage: message,
      createdAt: new Date()
    });
    return `[MOCK MODE] I have logged a transaction of ${amount} Rs. (Database: In-Memory)`;
  } 
  
  if (msgLower.includes('summary') || msgLower.includes('report') || msgLower.includes('how much') || msgLower.includes('sales')) {
    const list = inMemoryDb.filter(t => t.fromNumber === from);
    const income = list.filter(t => t.type === 'INCOME').reduce((s, t) => s + t.amount, 0);
    const expense = list.filter(t => t.type === 'EXPENSE').reduce((s, t) => s + t.amount, 0);
    return `[MOCK MODE] You have logged ${list.length} transactions. Total Sales: ${income} Rs. Total Expenses: ${expense} Rs. Profit: ${income - expense} Rs.`;
  }

  return `[MOCK MODE] Hello! (Groq API key is not configured). I heard you say: "${message}"`;
}

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
