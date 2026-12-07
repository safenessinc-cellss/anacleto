import express from "express";
import http from "http";
import path from "path";
import dotenv from "dotenv";
// import estático de vite eliminado - se usa import dinámico en desarrollo
import { generateText } from "ai";
import { AI_CONFIG, getAIModel } from "./src/server/ai-config.js";
import { generateValidatedJson, parseAIJson } from "./src/server/ai-json.js";
import { normalizeBudgetAIDraftResponse } from "./src/server/budget-ai-response.js";
import { loadCatalogFromFirestore, loadQuoteFromFirestore, loadCollectionFromFirestore, refreshCatalogMatchesFromFirestore } from "./src/server/firestore-data.js";
import technicalDrawingHandler from "./api/technical-drawing.js";
import approvedSnapshotHandler from "./api/approved-snapshot.js";
import supplierCatalogVisionHandler from "./api/supplier-catalog-vision.js";
import publicQuoteEstimateHandler from "./api/public/quote-estimate.js";
import publicProposalHandler from "./api/proposta.js";
import architecturalVisualizationHandler from "./api/public/architectural-visualization.js";
import generate3DRenderHandler from "./api/generate-3d-render.js";
import technicalOptionsHandler from "./src/server/supplier-api/technical-options.js";
import generateBomHandler from "./src/server/supplier-api/generate-bom.js";
import compareBomHandler from "./src/server/supplier-api/compare-bom.js";
import marketResearchHandler from "./src/server/supplier-api/market-research.js";
import { recordAIAudit } from "./src/server/ai-audit.js";
import { authenticateFirebaseRequest } from "./src/server/firebase-auth.js";
import { hasAIRole } from "./src/server/ai-roles.js";
import { getAIRateLimit } from "./src/server/ai-limits.js";
import { normalizeNonNegativeQuantity } from "./src/server/quantity.js";
import { buildBudgetAIFallback } from "./src/server/budget-fallback.js";
import { consumeRateLimit, getClientIp } from "./src/server/rate-limit.js";
import { hasConfirmedCatalogPrice } from "./src/utils/catalog-price-validation.js";
import { google } from "googleapis";
import { GoogleGenAI } from "@google/genai";
import firebaseConfig from "./firebase-applet-config.json" with { type: "json" };

// Load .env.local first if available, then fallback to .env
dotenv.config({ path: ".env.local" });
dotenv.config();

// Create Express app and HTTP server
const app = express();
const httpServer = http.createServer(app);
app.use(express.json({ limit: "16mb" }));
// Supplier technical endpoints are mounted on the main Express API because
// Vercel rewrites /api/* requests to api/index.ts in this project.
app.get("/api/supplier/technical-options", (req, res) => technicalOptionsHandler(req, res));
app.post("/api/supplier/generate-bom", (req, res) => generateBomHandler(req, res));
app.post("/api/supplier/compare-bom", (req, res) => compareBomHandler(req, res));
app.post("/api/supplier/market-research", (req, res) => marketResearchHandler(req, res));
app.post(["/api/supplier-catalog-vision", "/api/supplier/catalogo"], (req, res) => supplierCatalogVisionHandler(req, res));
app.post("/api/public/architectural-visualization", architecturalVisualizationHandler);
app.post("/api/generate-3d-render", generate3DRenderHandler);

const PORT = 3000;

// Vercel AI Gateway supplies authentication in previews and deployments.

const requireFirebaseAuth: express.RequestHandler = async (req, res, next) => {
  try {
    const user = await authenticateFirebaseRequest(req);
    if (!user) return res.status(401).json({ error: "Sessão inválida ou expirada. Entre novamente.", code: "INVALID_SESSION" });
    res.locals.firebaseUser = user;
    return next();
  } catch (error: any) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    const status = Number(error?.statusCode || (timedOut ? 503 : 503));
    console.error("[FIREBASE_AUTH] validation failed", {
      code: timedOut ? "FIREBASE_AUTH_TIMEOUT" : "FIREBASE_AUTH_UNAVAILABLE",
      status,
      message: String(error?.message || error).slice(0, 500),
    });
    return res.status(status >= 400 && status < 600 ? status : 503).json({
      error: "Não foi possível validar a sessão no momento.",
      code: timedOut ? "FIREBASE_AUTH_TIMEOUT" : "FIREBASE_AUTH_UNAVAILABLE",
    });
  }
};

const requireQuoteRole: express.RequestHandler = (_req, res, next) => {
  const user = res.locals.firebaseUser as { role?: string } | undefined;
  if (user && hasAIRole(user.role, "budget")) return next();
  return res.status(403).json({ error: "Seu perfil não tem autorização para operações comerciais e orçamentos." });
};

const requireFinanceRole: express.RequestHandler = (_req, res, next) => {
  const user = res.locals.firebaseUser as { role?: string } | undefined;
  if (user && hasAIRole(user.role, "financial")) return next();
  return res.status(403).json({ error: "Seu perfil não tem autorização para operações financeiras." });
};

function compactFinancialRows(rows: any[], fields: string[]) {
  return rows.slice(0, 120).map(row => Object.fromEntries(fields.filter(key => row[key] !== undefined).map(key => [key, row[key]])));
}

// Assistente Financeiro: answers only from the authenticated user's live business records.
app.post("/api/ai/financial-assistant", requireFirebaseAuth, requireFinanceRole, rateLimitByUser("financial-assistant", 15, 60_000), async (req, res) => {
  const startedAt = Date.now();
  const user = res.locals.firebaseUser as { uid?: string; email?: string };
  const question = String(req.body?.message || "").trim().slice(0, 3000);
  const language = String(req.body?.language || "pt").toLowerCase().startsWith("es") ? "es" : "pt";
  if (question.length < 3) return res.status(400).json({ error: "Digite uma pergunta financeira." });
  try {
    const names = ["quotes", "invoices", "inventory_items", "inventory_movements", "ledger_entries", "payables", "receivables", "purchase_orders"];
    const [loaded, catalogRows] = await Promise.all([
      Promise.all(names.map(name => loadCollectionFromFirestore(req, name, 250))),
      loadCatalogFromFirestore(req, { cacheTtlMs: 20_000, cacheKey: String(res.locals.firebaseUser?.uid || "") }),
    ]);
    const data = Object.fromEntries(names.map((name, index) => [name, loaded[index]]));
    const catalog = catalogRows.slice(0, 250).map(row => ({
      name: String(row.name || row.description || "Item"),
      sku: String(row.sku || row.code || ""),
      category: String(row.category || ""),
      unit: String(row.unit || "un"),
      price: Number(row.price || 0),
      supplier: String(row.supplier || ""),
      source: String(row.source || ""),
    }));
    const ledger = data.ledger_entries as any[];
    const cashIn = ledger.filter(x => ["inflow","income","entrada","in"].includes(String(x.direction || x.type || "").toLowerCase()) && !["void","cancelled","cancelado","estornado"].includes(String(x.status || "").toLowerCase())).reduce((s,x)=>s+Math.max(0,Number(x.amount||0)),0);
    const cashOut = ledger.filter(x => ["outflow","expense","saida","saída","out"].includes(String(x.direction || x.type || "").toLowerCase()) && !["void","cancelled","cancelado","estornado"].includes(String(x.status || "").toLowerCase())).reduce((s,x)=>s+Math.max(0,Number(x.amount||0)),0);
    const stock = (data.inventory_items as any[]).map(x => ({
      name: String(x.name || x.description || "Item"),
      sku: String(x.sku || x.code || ""),
      quantity: Number(x.quantity || 0),
      reservedQuantity: Number(x.reservedQuantity || 0),
      available: Math.max(0, Number(x.quantity || 0) - Number(x.reservedQuantity || 0)),
      minimumStock: Number(x.minimumStock || 0),
      unitCost: Number(x.unitCost ?? x.costPrice ?? x.averageCost ?? 0),
      unit: String(x.unit || "un"),
    }));
    const stockCostKnown = stock.filter(x => x.unitCost > 0).reduce((s,x)=>s+x.quantity*x.unitCost,0);
    const context = {
      currency: "BRL",
      collectionCounts: Object.fromEntries(names.map(name => [name, (data as any)[name].length])),
      cashLedger: { receivedRecorded: cashIn, paidRecorded: cashOut, netRecorded: cashIn - cashOut, note: "Calculado exclusivamente dos lançamentos efetivos em ledger_entries; não equivale ao lucro contábil." },
      quotes: compactFinancialRows(data.quotes, ["number","clientName","date","status","subtotal","taxAmount","discountAmount","total","currency","items"]),
      invoices: compactFinancialRows(data.invoices, ["number","clientName","date","dueDate","status","subtotal","taxAmount","total","currency","items"]),
      inventory: stock.slice(0, 150),
      catalog,
      inventoryMovements: compactFinancialRows(data.inventory_movements, ["itemName","type","quantity","reason","createdAt"]),
      payables: compactFinancialRows(data.payables, ["description","supplierName","amount","total","dueDate","status","paidAt"]),
      receivables: compactFinancialRows(data.receivables, ["description","clientName","amount","receivedAmount","dueDate","status","receivedAt"]),
      purchaseOrders: compactFinancialRows(data.purchase_orders, ["number","supplierName","documentNumber","issueDate","dueDate","status","subtotal","tax","total","items"]),
      inventoryKnownCostEstimate: stockCostKnown,
      inventoryCostCoverage: stock.length ? stock.filter(x => x.unitCost > 0).length + "/" + stock.length + " itens com custo unitário informado" : "sem itens",
    };
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-8).map((m:any)=>({role:m?.role==="assistant"?"assistant":"user",text:String(m?.text||"").slice(0,1200)})) : [];
    const result = await generateValidatedJson({
      capability: "chat",
      system: `Você é o Assistente Financeiro da Anacleto Esquadrias. Responda no idioma ${language === "es" ? "espanhol" : "português brasileiro"}. Use EXCLUSIVAMENTE os dados reais fornecidos no contexto. Não invente custos, preços, impostos, margens, lucros, datas ou saldos. Diferencie faturamento emitido, valores efetivamente recebidos, contas em aberto, compras registradas e pagamentos efetivos. Lucro só pode ser afirmado quando houver receita e custos efetivos suficientemente completos no ledger; caso contrário, explique a limitação. Para custo de alumínio/vidro, procure itens identificados no estoque e catálogo; se não houver custo unitário confiável, informe que o dado não está cadastrado. A resposta deve ser objetiva, explicar cálculos e apontar dados faltantes. Retorne somente JSON com answer (string), metrics (array de {label,value,explanation}), warnings (array de strings).`,
      prompt: `Dados atuais do sistema (BRL): ${JSON.stringify(context)}
Histórico recente: ${JSON.stringify(history)}
Pergunta: ${question}`,
      responseSchema: FINANCIAL_ASSISTANT_SCHEMA,
      validate: (value:any) => {
        if (!value || typeof value.answer !== "string" || !value.answer.trim() || !Array.isArray(value.metrics) || !Array.isArray(value.warnings)) throw new Error("Resposta financeira incompleta.");
        return { answer: value.answer.slice(0,8000), metrics: value.metrics.slice(0,8).map((m:any)=>({label:String(m?.label||"").slice(0,100),value:String(m?.value??"").slice(0,120),explanation:String(m?.explanation||"").slice(0,300)})), warnings: value.warnings.slice(0,8).map((w:any)=>String(w).slice(0,300)) };
      },
    });
    await recordAIAudit({serviceName:"FINANCIAL_ASSISTANT",modelUsed:AI_CONFIG.chat.model,input:{question,collectionCounts:context.collectionCounts},output:result,actorUid:user.uid,requestId:String(req.headers["x-request-id"]||""),startedAt,authorizationToken:String(req.headers.authorization||"").replace(/^Bearer\\s+/i,"")});
    return res.json(result);
  } catch (error:any) {
    try { await recordAIAudit({serviceName:"FINANCIAL_ASSISTANT",modelUsed:AI_CONFIG.chat.model,input:{question},error,actorUid:user.uid,requestId:String(req.headers["x-request-id"]||""),startedAt,authorizationToken:String(req.headers.authorization||"").replace(/^Bearer\\s+/i,"")}); } catch {}
    console.error("Financial assistant failed:", error?.message || error);
    return res.status(502).json({error:"O Assistente Financeiro não conseguiu consultar os dados agora. Verifique a conexão e tente novamente.",code:"FINANCIAL_ASSISTANT_UNAVAILABLE"});
  }
});

function rateLimitByUser(bucket: string, _limit: number, _windowMs: number): express.RequestHandler {
  return (req, res, next) => {
    const user = res.locals.firebaseUser as { uid?: string } | undefined;
    const identifier = user?.uid || getClientIp(req);
    let policy;
    try { policy = getAIRateLimit(bucket); }
    catch (error) {
      console.error("[AI_RATE_LIMIT] missing policy", { bucket, message: String((error as Error)?.message || error) });
      return res.status(500).json({ error: "Política de limite de IA não configurada.", code: "AI_RATE_LIMIT_POLICY_MISSING" });
    }
    void consumeRateLimit(bucket, identifier, policy.limit, policy.windowMs)
      .then(allowed => allowed
        ? next()
        : res.status(429).json({ error: "Muitas solicitações. Aguarde um momento e tente novamente.", code: "AI_RATE_LIMIT_EXCEEDED" }))
      .catch(error => {
        console.error("[AI_RATE_LIMIT] service unavailable", {
          bucket,
          message: String((error as Error)?.message || error).slice(0, 500),
        });
        return res.status(503).json({ error: "O controle de solicitações está indisponível. Tente novamente.", code: "AI_RATE_LIMIT_UNAVAILABLE" });
      });
  };
}

// ----------------------------------------------------
// 1. General AI Chat Proxy
// ----------------------------------------------------
const publicChatWindows = new Map<string, { count: number; resetAt: number }>();
function publicChatFallback(message: string, language: string): string {
 const q=message.toLowerCase(),es=language==="es",en=language==="en";
 if(/horar|abert|funcion|atend|abre|open|hours/.test(q))return es?"La atención y las visitas técnicas se coordinan mediante cita. WhatsApp +55 51 99819-3931 para confirmar disponibilidad.":en?"Service and technical visits are arranged by appointment. WhatsApp +55 51 99819-3931 to confirm availability.":"O atendimento e as visitas técnicas são mediante agendamento. WhatsApp +55 51 99819-3931 para confirmar disponibilidade.";
 if(/garant|warrant/.test(q))return es?"Garantía estructural de 5 años para esquadrias de aluminio y hasta 10 años de fábrica para vidrios templados certificados, según condiciones del fabricante.":en?"5-year structural warranty for aluminum frames and up to 10-year manufacturer warranty for certified tempered glass, subject to terms.":"Garantia estrutural de 5 anos para esquadrias de alumínio e até 10 anos de fábrica para vidros temperados certificados, conforme condições do fabricante.";
 if(/or[cç]ament|presupuest|budget|pre[cç]o|price|valor/.test(q))return es?"El presupuesto final depende de medidas, materiales, acabados y visita técnica. Solicite medición por WhatsApp +55 51 99819-3931.":en?"Final quotes depend on measurements, materials, finishes and a technical visit. Request a measurement via WhatsApp +55 51 99819-3931.":"O orçamento final depende das medidas, materiais, acabamentos e visita técnica. Solicite medição pelo WhatsApp +55 51 99819-3931.";
 return es?"Puedo orientar sobre ventanas, puertas, cerramientos y vidrios. Contacte WhatsApp +55 51 99819-3931.":en?"I can help with windows, doors, enclosures and glass. Contact WhatsApp +55 51 99819-3931.":"Posso orientar sobre janelas, portas, fechamentos e vidros. Fale pelo WhatsApp +55 51 99819-3931.";
}
app.options("/api/chat",(_req,res)=>res.status(204).end());
app.get("/api/chat",(_req,res)=>res.json({ok:true,service:"anacleto-public-chat"}));
app.post("/api/chat",async(req,res)=>{
 const ip=String(req.headers["x-real-ip"]||req.headers["x-forwarded-for"]||req.socket.remoteAddress||"unknown").split(",")[0].trim(),now=Date.now(),quota=publicChatWindows.get(ip);
 if(!quota||now>=quota.resetAt)publicChatWindows.set(ip,{count:1,resetAt:now+60000});else if(quota.count>=12)return res.status(429).json({response:publicChatFallback(String(req.body?.message||""),String(req.body?.language||"pt")),code:"RATE_LIMITED"});else quota.count++;
 const {message,history,language="pt"}=req.body||{};if(typeof message!=="string"||!message.trim())return res.status(400).json({error:"Mensagem obrigatória."});
 const fallback=publicChatFallback(message,language);
 try{
  if(!process.env.AI_GATEWAY_API_KEY&&!process.env.GEMINI_API_KEY&&!process.env.GOOGLE_API_KEY)return res.json({response:fallback,fallback:true});
  const systemInstruction="Você é o assistente comercial da Anacleto Esquadrias, em São Leopoldo, RS. Responda no idioma "+language+". Não invente preços nem disponibilidade. Garantia: 5 anos estrutural nas esquadrias de alumínio e até 10 anos de fábrica para vidros temperados certificados. WhatsApp +55 51 99819-3931.";
  const geminiKey=process.env.GEMINI_API_KEY||process.env.GOOGLE_API_KEY;
  if(geminiKey){const {GoogleGenAI}=await import("@google/genai");const client=new GoogleGenAI({apiKey:geminiKey});const historyContents=Array.isArray(history)?history.slice(-8).map((m:any)=>({role:m.role==="assistant"?"model":"user",parts:[{text:String(m.text||m.content||"").slice(0,1500)}]})):[];const response=await client.models.generateContent({model:"gemini-3.8-flash",contents:[...historyContents,{role:"user",parts:[{text:message.trim().slice(0,3000)}]}],config:{systemInstruction,temperature:0.5,maxOutputTokens:700}});return res.json({response:response.text||fallback,fallback:!response.text});}
  const gatewayHistory=Array.isArray(history)?history.slice(-8).map((m:any)=>({role:m.role==="assistant"?"assistant":"user",content:String(m.text||m.content||"").slice(0,1500)})):[];
  const result=await generateText({model:getAIModel("chat"),system:systemInstruction,messages:[...gatewayHistory,{role:"user",content:message.trim().slice(0,3000)}] as any,temperature:0.5,maxOutputTokens:700});
  return res.json({response:result.text||fallback,fallback:!result.text});
 }catch(error){console.error("Public chat provider unavailable; local fallback:",error);return res.json({response:fallback,fallback:true});}
});

// ----------------------------------------------------
// 2. Quotes & Invoices AI Agent (/api/ai/quote-agent)
// ----------------------------------------------------


const QUOTE_AGENT_SCHEMA = {
  type: "OBJECT",
  properties: {
    reply: {type:"STRING"}, action: {type:"STRING",enum:["update_quote","generate_invoice","none"]},
    items: {type:"ARRAY",items:{type:"OBJECT",properties:{
      id:{type:"STRING"},description:{type:"STRING"},sku:{type:"STRING"},catalogItemId:{type:"STRING"},catalogSource:{type:"STRING"},
      quantity:{type:"NUMBER"},unitPrice:{type:"NUMBER"},subtotal:{type:"NUMBER"},priceSource:{type:"STRING",enum:["catalog","pending","existing","manual"]}
    },required:["description","quantity","unitPrice"]}},
    taxRate:{type:"NUMBER"},discountRate:{type:"NUMBER"},notes:{type:"STRING"}
  }, required:["reply","action","items","taxRate","discountRate","notes"]
};
const BUDGET_ITEMS_SCHEMA = {
  type:"OBJECT",
  properties:{
    items:{type:"ARRAY",items:{type:"OBJECT",properties:{
      description:{type:"STRING"},qty:{type:"NUMBER"},price:{type:"NUMBER"},sku:{type:"STRING"},
      catalogItemId:{type:"STRING"},supplier:{type:"STRING"},category:{type:"STRING"},
      variant:{type:"STRING"},side:{type:"STRING"},priceSource:{type:"STRING",enum:["catalog","pending"]}
    },required:["description","qty","price"]}},
    notes:{type:"STRING"},
    pendingQuestions:{type:"ARRAY",items:{type:"STRING"}},
    visitRequired:{type:"BOOLEAN"},
    visitReason:{type:"STRING"}
  },
  required:["items","notes","pendingQuestions","visitRequired","visitReason"]
};
const FINANCIAL_ASSISTANT_SCHEMA = {
  type:"OBJECT",
  properties:{
    answer:{type:"STRING"},
    metrics:{type:"ARRAY",items:{type:"OBJECT",properties:{label:{type:"STRING"},value:{type:"STRING"},explanation:{type:"STRING"}},required:["label","value","explanation"]}},
    warnings:{type:"ARRAY",items:{type:"STRING"}}
  }, required:["answer","metrics","warnings"]
};

function normalizeCatalogName(value: unknown) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
function findExactCatalogItem(item: any, catalog: any[]) {
  const sku = String(item?.sku || item?.code || "").trim().toLowerCase();
  const catalogId = String(item?.catalogItemId || item?.itemId || "").trim();
  const source = String(item?.catalogSource || item?.source || "").trim();
  const description = normalizeCatalogName(item?.description);
  return catalog.find((row: any) => {
    if (source && row?.source && String(row.source) !== source) return false;
    const rowSku = String(row?.sku || row?.code || "").trim().toLowerCase();
    const idMatches = !!catalogId && String(row?.id || "") === catalogId;
    const skuMatches = !!sku && !!rowSku && sku === rowSku;
    if (catalogId && sku) return idMatches && skuMatches;
    if (catalogId) return idMatches;
    if (sku) return skuMatches;
    const rowName = normalizeCatalogName(row?.name || row?.description);
    return !!description && !!rowName && description === rowName;
  });
}
function hasVerifiedCatalogPrice(row: any): boolean {
  return hasConfirmedCatalogPrice(row);
}
function selectRelevantBudgetCatalog(prompt: string, catalog: any[], limit = 450) {
  const tokens = normalizeCatalogName(prompt).split(/\s+/).filter((token: string) => token.length >= 3);
  const scored = catalog.map((row: any) => {
    const searchable = normalizeCatalogName([
      row.name, row.description, row.sku, row.code, row.category, row.supplier,
      row.system, row.systemName, row.model, row.modelName, row.line, row.family,
      row.variant, row.side, row.material, row.color, row.finish, row.tags,
      row.compatibility, row.application
    ].filter(Boolean).join(" "));
    const score = tokens.reduce((total: number, token: string) => total + (searchable.includes(token) ? 1 : 0), 0);
    return { row, score };
  });
  const relevant = scored.filter((entry: any) => entry.score > 0).sort((a: any, b: any) => b.score - a.score);
  const selected = relevant.slice(0, limit).map((entry: any) => entry.row);
  // Keep a representative spread of technical categories when the prompt is broad.
  if (selected.length < limit) {
    const seen = new Set(selected.map((row: any) => row.id));
    for (const row of catalog) {
      if (selected.length >= limit) break;
      if (!seen.has(row.id)) { selected.push(row); seen.add(row.id); }
    }
  }
  return selected.map((row: any) => ({
    id: String(row.id || ""), name: String(row.name || row.description || ""),
    sku: String(row.sku || row.code || ""), code: String(row.code || row.sku || ""),
    category: String(row.category || ""), supplier: String(row.supplier || ""),
    unit: String(row.unit || "un"), price: hasVerifiedCatalogPrice(row) ? row.price : null,
    priceStatus: hasVerifiedCatalogPrice(row) ? "verified" : (Number(row.price) > 0 ? "registered_unverified" : "pending"),
    system: String(row.system || row.systemName || row.model || row.modelName || row.line || row.family || ""),
    variant: String(row.variant || row.variantName || ""), side: String(row.side || row.hand || ""),
    material: String(row.material || ""), color: String(row.color || ""),
    compatibility: String(row.compatibility || row.application || ""),
    source: String(row.source || "")
  }));
}

// ----------------------------------------------------
// 2. Quotes & Invoices AI Agent (/api/ai/quote-agent)
// ----------------------------------------------------
app.post("/api/ai/quote-agent", requireFirebaseAuth, requireQuoteRole, rateLimitByUser("quote-agent", 30, 60_000), async (req, res) => {
  const aiStartedAt = Date.now();
  const aiUsage = { inputTokens: 0, outputTokens: 0 };
  try {
    const message = String(req.body?.message || "").trim();
    const requestedQuote = req.body?.currentQuote && typeof req.body.currentQuote === "object" ? req.body.currentQuote : {};
    const quoteId = String(requestedQuote.id || "").trim();
    if (!quoteId) return res.status(400).json({ error: "Selecione um orçamento salvo antes de usar o agente." });
    const storedQuote = await loadQuoteFromFirestore(req, quoteId);
    if (!storedQuote) return res.status(404).json({ error: "Orçamento não encontrado no banco de dados." });
    const currentQuote = { ...storedQuote, id: quoteId };
    const storedQuoteItems = Array.isArray(storedQuote.items) ? storedQuote.items : [];
    if (!message) return res.status(400).json({ error: "Mensagem obrigatória." });
    let catalog = (await loadCatalogFromFirestore(req, { cacheTtlMs: 20_000, cacheKey: String(res.locals.firebaseUser?.uid || "") })).slice(0, 1000);
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-10).map((entry: any) => ({
      role: entry?.role === "assistant" ? "assistant" : "user",
      text: String(entry?.text || "").slice(0, 2000),
    })) : [];
    const systemPrompt = `
Você é o agente técnico de orçamentos da Anacleto Esquadrias.
Responda exclusivamente JSON válido: {"reply":"...","action":"update_quote|generate_invoice|none","items":[{"id":"...","description":"nome EXATO do catálogo quando houver correspondência","sku":"","catalogItemId":"","catalogSource":"","quantity":1,"unitPrice":0,"subtotal":0,"priceSource":"catalog|pending"}],"taxRate":0,"discountRate":0,"notes":""}.
Orçamento atual: ${JSON.stringify(currentQuote)}
Catálogo real: ${JSON.stringify(catalog)}
Regras obrigatórias:
- Preserve TODAS as linhas atuais, seus IDs, quantidades e preços quando o usuário não pedir alteração.
- Ao adicionar itens, devolva também todas as linhas que já existiam sem alterações.
- Use somente itens do catálogo com correspondência exata por SKU/código, ID ou nome completo. Informe sku, catalogItemId e catalogSource quando existirem.
- O servidor validará os preços contra o catálogo. Se não houver correspondência exata, unitPrice=0 e priceSource="pending".
- Nunca estime/invente preços, impostos, medidas ou custos. Medidas ausentes devem aparecer em notes como pendências.
- Só altere imposto ou desconto quando o usuário solicitar explicitamente.
- "generate_invoice" só pode ser retornado quando o usuário pedir explicitamente a emissão da fatura. Isso NÃO aprova o orçamento.
- Se não houver alteração solicitada, use action="none".
`;
    const transcript = history.map((entry: any) => `${entry.role}: ${entry.text}`).join("\
");
    const parsed = await generateValidatedJson({
      capability: "quote",
      system: systemPrompt,
      prompt: `Histórico recente:\
${transcript}\
\
Solicitação atual: ${message}`,
      responseSchema: QUOTE_AGENT_SCHEMA,
      onGeneration: ({ usage }) => {
        aiUsage.inputTokens += Number(usage?.inputTokens ?? usage?.promptTokens ?? 0);
        aiUsage.outputTokens += Number(usage?.outputTokens ?? usage?.completionTokens ?? 0);
      },
      validate: (value: any) => {
        if (!value || typeof value !== "object" || !Array.isArray(value.items)) throw new Error("Resposta de orçamento incompleta.");
        if (value.items.length > 150) throw new Error("O orçamento excede o limite de 150 linhas.");
        for (const item of value.items) {
          const quantity = Number(item?.quantity);
          if (!String(item?.description || "").trim() || !Number.isFinite(quantity) || quantity <= 0) throw new Error("A IA retornou uma linha de orçamento inválida.");
        }
        return value;
      },
    });
    catalog = await refreshCatalogMatchesFromFirestore(req, catalog, parsed.items);
    await recordAIAudit({
      serviceName: "BUDGET", modelUsed: AI_CONFIG.quote.model,
      input: { message, history, currentQuote },
      output: parsed, usage: aiUsage, actorUid: res.locals.firebaseUser?.uid,
      requestId: String(req.headers["x-request-id"] || ""),
      startedAt: aiStartedAt,
      authorizationToken: String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""),
    });
    const items = parsed.items.map((item: any, index: number) => {
      const quantity = Number(item.quantity);
      if (!String(item.description || "").trim() || !Number.isFinite(quantity) || quantity <= 0) throw new Error("A IA retornou uma linha de orçamento inválida.");
      const match = findExactCatalogItem(item, catalog);
      const existingItem = Array.isArray(currentQuote.items)
        ? currentQuote.items.find((row: any) => String(row?.id || "") === String(item.id || ""))
        : undefined;
      const catalogPrice = match ? Number(match.price) : 0;
      const confirmed = hasVerifiedCatalogPrice(match) && Number.isFinite(catalogPrice) && catalogPrice >= 0;
      const storedExistingItem = storedQuoteItems.find((row: any) => String(row?.id || "") === String(existingItem?.id || ""));
      const normalizeIdentity = (value: unknown) => String(value || "").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").trim().toLowerCase();
      const sameExistingIdentity = !!storedExistingItem &&
        (item.sku === undefined || normalizeIdentity(item.sku) === normalizeIdentity(storedExistingItem.sku)) &&
        (item.catalogItemId === undefined || String(item.catalogItemId || "") === String(storedExistingItem.catalogItemId || "")) &&
        (item.itemId === undefined || String(item.itemId || "") === String(storedExistingItem.itemId || "")) &&
        (item.description === undefined || normalizeIdentity(item.description) === normalizeIdentity(storedExistingItem.description));
      const existingPrice = Number(storedExistingItem?.unitPrice);
      const hasStoredPrice = storedExistingItem?.unitPrice !== undefined && storedExistingItem?.unitPrice !== null && String(storedExistingItem.unitPrice).trim() !== "";
      const preservedExistingPrice = !confirmed && sameExistingIdentity && hasStoredPrice && Number.isFinite(existingPrice) && existingPrice >= 0;
      const unitPrice = confirmed ? catalogPrice : preservedExistingPrice ? existingPrice : 0;
      return {
        id: String(item.id || `ai-${index + 1}`),
        itemId: String(match?.id || item.itemId || (sameExistingIdentity ? existingItem?.itemId : "") || ""),
        description: String(item.description).slice(0, 500),
        quantity,
        unitPrice,
        subtotal: Number((quantity * unitPrice).toFixed(2)),
        sku: confirmed ? String(match.sku || match.code || "") : String(item.sku || (sameExistingIdentity ? existingItem?.sku : "") || ""),
        catalogItemId: confirmed ? String(match.id || "") : String(item.catalogItemId || (sameExistingIdentity ? existingItem?.catalogItemId : "") || ""),
        catalogSource: confirmed ? String(match.source || "") : String(item.catalogSource || (sameExistingIdentity ? existingItem?.catalogSource : "") || ""),
        priceSource: confirmed ? "catalog" : preservedExistingPrice ? "existing" : "pending",
      };
    });
    // Não permita que valores padrão do JSON da IA zerem taxas existentes.
    // Só aceite uma alteração quando a solicitação mencionar o campo e indicar uma mudança explícita.
    const normalizedRequest = normalizeCatalogName(message);
    const changeVerb = /(mude|alter|ajust|defin|coloque|apliqu|remov|retir|zer|reduz|aument|troqu)/.test(normalizedRequest);
    const taxMentioned = /(imposto|tributo|taxa|icms|ipi|iss)/.test(normalizedRequest);
    const discountMentioned = /(desconto|abatimento)/.test(normalizedRequest);
    const taxChangeRequested = taxMentioned && (changeVerb || /\d/.test(message));
    const discountChangeRequested = discountMentioned && (changeVerb || /\d/.test(message));
    const taxRate = taxChangeRequested && parsed.taxRate !== undefined && parsed.taxRate !== null
      ? Number(parsed.taxRate) : Number(currentQuote.taxRate || 0);
    const discountRate = discountChangeRequested && parsed.discountRate !== undefined && parsed.discountRate !== null
      ? Number(parsed.discountRate) : Number(currentQuote.discountRate || 0);
    if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100 || !Number.isFinite(discountRate) || discountRate < 0 || discountRate > 100) {
      throw new Error("Percentual de imposto ou desconto inválido.");
    }
    return res.json({
      reply: String(parsed.reply || "Itens preparados. Confirme as medidas e os preços pendentes antes de aprovar."),
      action: ["generate_invoice", "none"].includes(parsed.action) ? parsed.action : "update_quote",
      items,
      taxRate,
      discountRate,
      notes: String(parsed.notes || ""),
    });
  } catch (err: any) {
    try {
      await recordAIAudit({
        serviceName: "BUDGET", modelUsed: AI_CONFIG.quote.model,
        input: req.body || null, error: err,
        actorUid: res.locals.firebaseUser?.uid,
        requestId: String(req.headers["x-request-id"] || ""),
        startedAt: aiStartedAt,
        authorizationToken: String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""),
      });
    } catch (auditError) { console.error("Quote failure audit could not be persisted:", auditError); }
    console.error("Quote agent error:", {
      message: err?.message || String(err),
      name: err?.name || "Error",
      cause: err?.cause?.message || err?.cause || null,
      statusCode: err?.statusCode || err?.status || null,
      model: AI_CONFIG.quote.model,
    });
    return res.status(502).json({
      error: "O agente de orçamento está temporariamente indisponível. Verifique a configuração do Vercel AI Gateway e tente novamente.",
      code: "QUOTE_AI_UNAVAILABLE",
    });
  }
});

app.post("/api/ai/budget-items", requireFirebaseAuth, requireQuoteRole, rateLimitByUser("budget-items", 30, 60_000), async (req, res) => {
  const aiStartedAt = Date.now();
  const aiUsage = { inputTokens: 0, outputTokens: 0 };
  try {
    const prompt = String(req.body?.prompt || "").trim().slice(0, 6000);
    const language = String(req.body?.language || "pt").slice(0, 8);
    if (prompt.length < 5) return res.status(400).json({ error: "Descreva o serviço ou produto para orçar." });
    const requestId = String(req.headers["x-request-id"] || req.headers["x-vercel-id"] || "");
    const catalogStartedAt = Date.now();
    let fullCatalog: any[] = [];
    let catalogLoadWarning = "";
    try {
      fullCatalog = await loadCatalogFromFirestore(req, { cacheTtlMs: 20_000, cacheKey: String(res.locals.firebaseUser?.uid || "") });
    } catch (catalogError: any) {
      // The AI must still interpret the customer's request when the catalog is unavailable.
      // In that case every price stays pending; catalog access must never block draft generation.
      catalogLoadWarning = String(catalogError?.message || catalogError).slice(0, 500);
      console.warn("[BUDGET_ITEMS_AI] catalog_unavailable", { requestId, message: catalogLoadWarning });
    }
    const catalogLoadMs = Date.now() - catalogStartedAt;
    let catalog = selectRelevantBudgetCatalog(prompt, fullCatalog, 450);
    console.info("[BUDGET_ITEMS_AI] catalog_loaded", { requestId, catalogLoadMs, totalCatalogRows: fullCatalog.length, selectedCatalogRows: catalog.length, catalogAvailable: !catalogLoadWarning });
    const generationStartedAt = Date.now();
    const parsed = await generateValidatedJson({
      capability: "budget",
      system: `Você é o engenheiro orçamentista da Anacleto Esquadrias. Responda somente JSON com items, notes, pendingQuestions (perguntas objetivas que faltam para fechar o orçamento), visitRequired (boolean) e visitReason (motivo da visita, ou string vazia). Idioma: ${language}. Catálogo real relevante: ${JSON.stringify(catalog)}.
Interprete o conceito comercial informado (por exemplo janela/porta de correr, abrir, maxim-ar, box, linha Lux, Gold ou outro nome comercial) e identifique no catálogo o sistema/linha compatível. Monte uma lista de materiais completa para fabricar e instalar o conjunto: perfis específicos do sistema, travessas/montantes, folhas/marcos, roldanas, fechos/fechaduras, puxadores, escovas, borrachas/juntas, parafusos, cantoneiras, baguetes, acessórios e vidro conforme a tipologia. Inclua somente componentes aplicáveis à tipologia; não acrescente peças genéricas sem justificativa.
Procure primeiro no catálogo pelos campos de sistema/linha/modelo/família, compatibilidade, categoria, SKU/código e variante. Use o registro real mais específico e retorne o SKU e catalogItemId EXATOS do registro escolhido. Quando houver opções esquerda/direita, cor, acabamento, dimensão ou variante, selecione somente se o pedido ou os dados técnicos determinarem; caso contrário, crie linha pendente e explique a escolha necessária em notes. Nunca confunda peças parecidas ou lados diferentes.
Não invente medidas, quantidade de folhas, perímetros, cortes, consumo, códigos nem compatibilidade. Quando a quantidade não estiver explícita nem puder ser calculada por regra técnica verificada, use qty=0 e marque a quantidade como pendente; nunca use 1 como valor padrão. Dimensões no formato A × L significam primeiro ALTURA e depois LARGURA. Só aceite medidas com unidade explícita (mm, cm ou m); sem unidade, mantenha a dimensão pendente. Se faltarem medidas ou configuração necessárias para calcular quantidades, apresente as linhas como estimativas de levantamento/pendentes e explique exatamente quais medidas/configurações o usuário precisa informar. Quantidades só podem ser calculadas quando deriváveis de medidas e regras técnicas existentes no catálogo; não presuma dimensões padrão.
O preço será substituído pelo servidor pelo valor registrado. Só informe sku/catalogItemId de um registro real do catálogo. Se não houver correspondência inequívoca, deixe sku/catalogItemId vazios, price=0 e priceSource="pending". Preço ausente, zero ou não verificado deve permanecer pendente. Nunca invente preço, custo, imposto, margem ou valor.
Preencha pendingQuestions com perguntas curtas e específicas sempre que faltarem medidas, tipologia, acabamento, quantidade, acesso, condições do local ou decisões do cliente. Não faça perguntas genéricas se puder identificar exatamente o dado ausente. Use visitRequired=true quando a execução depender de medição presencial, inspeção do terreno/estrutura, avaliação de acesso, instalações existentes ou condições locais; explique o motivo em visitReason. Para trabalhos como reformas residenciais/comerciais, piscinas, lareiras, churrasqueiras, pergolados, estruturas de madeira ou madeira laminada colada (MLC) e construção civil, não presuma condições do local: gere orçamento preliminar e sinalize avaliação presencial quando necessária. Se não houver pendências reais, retorne array vazio, visitRequired=false e visitReason vazio.`,
      prompt,
      responseSchema: BUDGET_ITEMS_SCHEMA,
      onGeneration: ({ usage }) => {
        aiUsage.inputTokens += Number(usage?.inputTokens ?? usage?.promptTokens ?? 0);
        aiUsage.outputTokens += Number(usage?.outputTokens ?? usage?.completionTokens ?? 0);
      },
      validate: normalizeBudgetAIDraftResponse,
    });
    const catalogRefreshStartedAt = Date.now();
    try {
      catalog = await refreshCatalogMatchesFromFirestore(req, catalog, parsed.items);
    } catch (refreshError: any) {
      // Fail closed for pricing: keep the AI-generated scope, but do not confirm prices
      // when the latest catalog records could not be revalidated.
      console.warn("[BUDGET_ITEMS_AI] catalog_refresh_unavailable", { requestId, message: String(refreshError?.message || refreshError).slice(0, 500) });
      catalog = [];
      catalogLoadWarning = catalogLoadWarning || "Os preços não puderam ser revalidados no catálogo.";
    }
    const catalogRefreshMs = Date.now() - catalogRefreshStartedAt;
    console.info("[BUDGET_ITEMS_AI] generation_completed", { requestId, generationMs: Date.now() - generationStartedAt, catalogLoadMs, catalogRefreshMs, totalMs: Date.now() - aiStartedAt, generatedItems: parsed.items.length });
    await recordAIAudit({
      serviceName: "BUDGET", modelUsed: AI_CONFIG.budget.model,
      input: { prompt, language, catalogCount: catalog.length },
      output: parsed, usage: aiUsage, actorUid: res.locals.firebaseUser?.uid,
      requestId: String(req.headers["x-request-id"] || ""),
      startedAt: aiStartedAt,
      authorizationToken: String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""),
    });
    const items = parsed.items.map((item: any) => {
      const qty = Number(item.qty);
      if (!String(item.description || "").trim() || !Number.isFinite(qty) || qty < 0) throw new Error("Linha inválida retornada pela IA.");
      const match = findExactCatalogItem(item, catalog);
      const catalogPrice = match ? Number(match.price) : 0;
      const confirmed = hasVerifiedCatalogPrice(match) && Number.isFinite(catalogPrice) && catalogPrice > 0;
      const identity = match || null;
      const details = [
        item.variant ? "Variante: " + String(item.variant) : "",
        item.side ? "Lado: " + String(item.side) : "",
        identity?.supplier ? "Fornecedor: " + String(identity.supplier) : item.supplier ? "Fornecedor sugerido: " + String(item.supplier) : "",
        identity?.category ? "Categoria: " + String(identity.category) : item.category ? "Categoria: " + String(item.category) : "",
        !confirmed ? "Preço/identificação pendente de validação no catálogo." : "Referência: " + String(identity.sku || identity.code || "")
      ].filter(Boolean).join(" · ");
      return {
        description: String(item.description).slice(0, 500),
        qty,
        price: confirmed ? catalogPrice : 0,
        sku: confirmed ? String(identity.sku || identity.code || "") : String(item.sku || ""),
        catalogItemId: confirmed ? String(identity.id || "") : "",
        catalogSource: confirmed ? String(identity.source || "") : "",
        supplier: confirmed ? String(identity.supplier || "") : String(item.supplier || ""),
        category: confirmed ? String(identity.category || "") : String(item.category || ""),
        variant: String(item.variant || identity?.variant || ""),
        side: String(item.side || identity?.side || ""),
        priceSource: confirmed ? "catalog" : "pending",
        notes: details,
      };
    });
    return res.json({
      items,
      notes: [String(parsed.notes || ""), catalogLoadWarning].filter(Boolean).join(" "),
      pendingQuestions: Array.isArray(parsed.pendingQuestions) ? parsed.pendingQuestions : [],
      visitRequired: parsed.visitRequired === true,
      visitReason: String(parsed.visitReason || ""),
    });
  } catch (err: any) {
    try {
      await recordAIAudit({
        serviceName: "BUDGET", modelUsed: AI_CONFIG.budget.model,
        input: req.body || null, error: err,
        actorUid: res.locals.firebaseUser?.uid,
        requestId: String(req.headers["x-request-id"] || ""),
        startedAt: aiStartedAt,
        authorizationToken: String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""),
      });
    } catch (auditError) { console.error("Budget failure audit could not be persisted:", auditError); }
    const requestId = String(req.headers["x-vercel-id"] || req.headers["x-request-id"] || "");
    const status = Number(err?.statusCode || err?.status || 502);
    console.error("[BUDGET_ITEMS_AI] failed", { requestId, code: err?.code || "BUDGET_AI_UNAVAILABLE", status, message: String(err?.message || err).slice(0, 1200), stack: err?.stack });
    const fallbackPrompt = String(req.body?.prompt || "").trim().slice(0, 6000);
    if (fallbackPrompt.length >= 5) {
      const fallback = buildBudgetAIFallback(fallbackPrompt);
      return res.status(200).json({ ...fallback, requestId });
    }
    return res.status(status >= 400 && status < 600 ? status : 502).json({ error: String(err?.message || "Falha ao gerar os itens do orçamento."), code: err?.code || "BUDGET_AI_UNAVAILABLE", requestId });
  }
});

function normalizeTechnicalBudget(rawBudget: any, pieces: any[], catalog: any[]) {
  const catalogRows = Array.isArray(catalog) ? catalog : [];
  const rawItems = Array.isArray(rawBudget?.items) ? rawBudget.items : pieces.map((piece: any) => ({
    pieceId: piece.id,
    description: piece.name || piece.material || "Componente técnico",
    quantity: normalizeNonNegativeQuantity(piece.quantity).quantity,
  }));
  // Preços do orçamento técnico só podem vir de uma correspondência exata no catálogo.
  // Nunca aceitar preço estimado pela IA nem associação por palavras parcialmente coincidentes.
  const items = rawItems.map((item: any, index: number) => {
    const normalizedQuantity = normalizeNonNegativeQuantity(item.quantity);
    const quantity = normalizedQuantity.quantity;
    const match = findExactCatalogItem(item, catalogRows);
    const catalogPrice = match ? Number(match.price) : 0;
    const confirmed = quantity > 0 && hasVerifiedCatalogPrice(match) && Number.isFinite(catalogPrice) && catalogPrice > 0;
    const unitPrice = confirmed ? catalogPrice : 0;
    return {
      ...item,
      id: item.id || `budget-${index + 1}`,
      sku: confirmed ? String(match.sku || match.code || "") : String(item.sku || ""),
      catalogItemId: confirmed ? String(match.id || "") : "",
      quantity,
      quantityPending: normalizedQuantity.pending,
      unitPrice,
      subtotal: quantity * unitPrice,
      priceSource: confirmed ? "catalogo" : "pendente",
      notes: [item.notes, normalizedQuantity.pending ? "Quantidade pendente de medição; não usar para fabricação." : ""].filter(Boolean).join(" · "),
    };
  });
  const subtotal = items.reduce((sum: number, item: any) => sum + item.subtotal, 0);
  const labor = Math.max(0, Number(rawBudget?.labor) || 0);
  return { currency: rawBudget?.currency || "BRL", items, subtotal, labor, total: subtotal + labor, notes: rawBudget?.notes || "Valores sincronizados com o catálogo quando disponível." };
}

// ----------------------------------------------------
// 3. Project intake AI (/api/ai/project-intake)
// ----------------------------------------------------
app.post("/api/ai/project-intake", requireFirebaseAuth, requireQuoteRole, rateLimitByUser("project-intake", 20, 60_000), async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim().slice(0, 180);
    const description = String(req.body?.description || "").trim().slice(0, 10000);
    const sourceUrl = String(req.body?.sourceUrl || "").trim().slice(0, 2000);
    if (!description) return res.status(400).json({ error: "Descreva o projeto para a IA organizar." });
    if (sourceUrl) {
      let parsed: URL;
      try { parsed = new URL(sourceUrl); } catch { return res.status(400).json({ error: "Endereço de referência inválido." }); }
      if (!["http:", "https:"].includes(parsed.protocol)) return res.status(400).json({ error: "O endereço deve usar HTTP ou HTTPS." });
    }
    const project = await generateValidatedJson({
      capability: "projectIntake",
      system: "Você é o analista de projetos da Anacleto. Organize o pedido em JSON estrito com name,code,category,client,summary,width,height,quantity,quantityPending,price,workItems,pendingQuestions,visitRequired,visitReason,assumptions. Separe serviços diferentes em workItems (title, category, description, quantity, unit, measurementPending). Inclua reformas, construção civil, esquadrias, vidro, madeira e madeira laminada colada (MLC), estruturas, piscinas, lareiras, churrasqueiras, pergolados e instalações. Não invente dimensões, quantidade, cliente, preço, código, material, condição do terreno ou prazo. Use 0 para números desconhecidos e quantityPending=true quando quantidade não for explícita. width e height são milímetros somente quando informados; price é BRL somente se informado pelo usuário. Liste em pendingQuestions perguntas objetivas necessárias para fechar o escopo. Use visitRequired=true quando exigir medição, inspeção de terreno/estrutura, acesso ou instalações existentes e explique em visitReason. Registre hipóteses não confirmadas em assumptions, sem apresentá-las como fatos. Se não houver pendências, use arrays vazios e visitRequired=false.",
      prompt: JSON.stringify({ name, description, sourceUrl }),
      validate: (value: any) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Resposta da IA inválida.");
        for (const field of ["name", "code", "category", "client", "summary"]) if (value[field] !== undefined && typeof value[field] !== "string") throw new Error("Campo textual inválido: " + field);
        for (const field of ["width", "height", "quantity", "price"]) if (value[field] !== undefined && !Number.isFinite(Number(value[field]))) throw new Error("Campo numérico inválido: " + field);
        for (const field of ["pendingQuestions", "workItems", "assumptions"]) if (value[field] !== undefined && !Array.isArray(value[field])) throw new Error("Campo de lista inválido: " + field);
        if (value.visitRequired !== undefined && typeof value.visitRequired !== "boolean") throw new Error("Campo visitRequired inválido.");
        return value;
      },
    });
    if (!project || typeof project !== "object" || Array.isArray(project)) throw new Error("Resposta da IA inválida.");
    return res.json({ project: {
      name: String(project.name || name || "Novo projeto").slice(0, 180),
      code: String(project.code || "").slice(0, 80),
      category: String(project.category || "Projeto").slice(0, 80),
      client: String(project.client || "").slice(0, 180),
      summary: String(project.summary || description).slice(0, 12000),
      width: Number(project.width) > 0 ? Number(project.width) : 0,
      height: Number(project.height) > 0 ? Number(project.height) : 0,
      quantity: Number(project.quantity) > 0 ? Number(project.quantity) : 0,
      quantityPending: project.quantityPending === true || !(Number(project.quantity) > 0),
      price: Number(project.price) > 0 ? Number(project.price) : 0,
      workItems: Array.isArray(project.workItems) ? project.workItems.slice(0, 40).map((item: any) => ({
        title: String(item?.title || "").slice(0, 180),
        category: String(item?.category || "Serviço").slice(0, 80),
        description: String(item?.description || "").slice(0, 2000),
        quantity: Number(item?.quantity) > 0 ? Number(item.quantity) : 0,
        unit: String(item?.unit || "").slice(0, 24),
        measurementPending: item?.measurementPending === true || !(Number(item?.quantity) > 0),
      })) : [],
      pendingQuestions: Array.isArray(project.pendingQuestions) ? project.pendingQuestions.map((q: any) => String(q || "").trim()).filter(Boolean).slice(0, 30) : [],
      visitRequired: project.visitRequired === true,
      visitReason: String(project.visitReason || "").slice(0, 1000),
      assumptions: Array.isArray(project.assumptions) ? project.assumptions.map((v: any) => String(v || "").trim()).filter(Boolean).slice(0, 30) : [],
    }});
  } catch (error: any) {
    console.error("Project intake AI error:", error?.message || error);
    return res.status(502).json({ error: "A IA não conseguiu estruturar o projeto agora. Tente novamente ou importe os arquivos sem IA." });
  }
});

// ----------------------------------------------------
// 4. Technical Drawing AI Agent (/api/ai/technical-drawing)
// ----------------------------------------------------
app.post("/api/public/quote-estimate", (req, res) => publicQuoteEstimateHandler(req, res));
app.all("/api/proposta", (req, res) => publicProposalHandler(req, res));

app.post("/api/ai/technical-drawing", async (req, res) => {
  try {
    await technicalDrawingHandler(req, res);
  } catch (error) {
    console.error("Unhandled technical drawing route failure:", error);
    if (!res.headersSent) {
      res.status(500).json({ error: "O serviço de desenho técnico encontrou uma falha inesperada.", code: "TECHNICAL_DRAWING_INTERNAL_ERROR" });
    }
  }
});
app.all("/api/approved-snapshot", (req, res) => approvedSnapshotHandler(req, res));

// Setup Vite Dev Server / Serve build static files
const startServer = async () => {
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    console.log("Starting server in DEVELOPMENT mode with Vite middleware...");
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === "true" ? false : { server: httpServer },
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    console.log("Starting server in PRODUCTION mode...");
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  httpServer.on("error", (err: any) => {
    console.error("HTTP server error:", err);
  });

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Anacleto Pro platform running on port ${PORT}`);
  });
};

// Vercel executa o Express como função serverless; não abra uma porta TCP durante a inicialização.
// O listener local só é iniciado fora do ambiente Vercel.
if (!process.env.VERCEL) {
  startServer().catch((err) => {
    console.error("Express startup failed:", err);
  });
}


// ============ Google Calendar Endpoint ============
app.post("/api/create-calendar-event", requireFirebaseAuth, async (req, res) => {
  try {
    const { name, email, phone, service, address, preferDate, preferTime, notes } = req.body;
    if (!name || !preferDate || !preferTime) {
      return res.status(400).json({ success: false, error: "Faltan datos obligatorios" });
    }

    // Autenticación con cuenta de servicio (JSON en variable de entorno)
    const credentialsJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
    if (!credentialsJson) {
      console.warn("GOOGLE_SERVICE_ACCOUNT_JSON no configurado; se omite Calendar.");
      return res.status(200).json({ success: false, skipped: true, reason: "No credentials" });
    }

    const auth = new google.auth.GoogleAuth({
      credentials: JSON.parse(credentialsJson),
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    const calendar = google.calendar({ version: "v3", auth });

    const startDateTime = `${preferDate}T${preferTime}:00`;
    const endHour = String(parseInt(preferTime.split(":")[0], 10) + 1).padStart(2, "0");
    const endDateTime = `${preferDate}T${endHour}:${preferTime.split(":")[1]}:00`;

    const event = {
      summary: `Visita Técnica — ${name}`,
      description: [
        `Cliente: ${name}`,
        `Telefone: ${phone || "-"}`,
        email ? `Email: ${email}` : null,
        `Serviço: ${service || "-"}`,
        `Endereço: ${address || "-"}`,
        notes ? `Notas: ${notes}` : null,
      ].filter(Boolean).join("\n"),
      location: address || "",
      start: { dateTime: startDateTime, timeZone: "America/Sao_Paulo" },
      end: { dateTime: endDateTime, timeZone: "America/Sao_Paulo" },
    };

    const calendarId = process.env.GOOGLE_CALENDAR_ID || "primary";
    const response = await calendar.events.insert({
      calendarId,
      requestBody: event,
    });

    console.log(`✅ Evento creado en Calendar: ${response.data.id}`);
    return res.json({ success: true, eventId: response.data.id, htmlLink: response.data.htmlLink });
  } catch (err: any) {
    console.error("❌ Error creando evento en Calendar:", err?.message || err);
    return res.status(500).json({ success: false, error: err?.message || "Error desconocido" });
  }
});


async function extractFinancialDocument(data: string, mimeType: string, fileName: string, prompt: string, maxOutputTokens = 4000) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) throw Object.assign(new Error("GEMINI_API_KEY não configurada para extração financeira. Configure a chave no ambiente Production do Vercel."), { statusCode: 503, code: "AI_PROVIDER_NOT_CONFIGURED" });
  const binary = Buffer.from(data, "base64");
  if (!binary.length || binary.length > 10 * 1024 * 1024) throw Object.assign(new Error("Documento vazio ou acima do limite de 10 MB."), { statusCode: 413 });
  const client = new GoogleGenAI({ apiKey });
  const model = (process.env.ANACLETO_DOCUMENT_MODEL || process.env.ANACLETO_AI_MODEL || "gemini-3.8-flash").replace(/^google\//, "");
  const requestParts: any[] = [{ text: prompt }, { inlineData: { mimeType, data: binary.toString("base64") } }];
  const deadline = Date.now() + Math.min(AI_CONFIG.documentExtraction.timeoutMs, 50_000);
  let response: any;
  let lastError: any;
  for (let attempt = 0; attempt < 2; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining < 1_500) break;
    try {
      response = await client.models.generateContent({
        model,
        contents: [{ role: "user", parts: requestParts }],
        config: {
          systemInstruction: "Você extrai informações de documentos. Use somente o conteúdo visível. Não invente nem complete dados ausentes. Marque campos ilegíveis como pendentes e retorne somente JSON válido.",
          responseMimeType: "application/json",
          temperature: 0.1,
          maxOutputTokens,
          abortSignal: AbortSignal.timeout(Math.min(remaining, attempt === 0 ? Math.max(5_000, remaining - 1_500) : remaining)),
        },
      });
      break;
    } catch (error: any) {
      lastError = error;
      const status = Number(error?.status || error?.statusCode || error?.cause?.status || 0);
      const retryable = [408, 429, 500, 502, 503, 504].includes(status) || /high demand|temporarily unavailable|resource exhausted/i.test(String(error?.message || ""));
      console.error("[FINANCIAL_DOCUMENT_AI] Gemini failed", { status, attempt, model, message: String(error?.message || error).slice(0, 800) });
      if (attempt === 0 && retryable && Date.now() + 500 < deadline) {
        await new Promise(resolve => setTimeout(resolve, 350));
        continue;
      }
      break;
    }
  }
  if (!response) throw Object.assign(new Error("Falha na extração financeira: " + String(lastError?.message || lastError || "provedor indisponível")), {
    statusCode: Number(lastError?.status || lastError?.statusCode || 503),
    code: "FINANCIAL_AI_PROVIDER_FAILED",
  });
  const validate = (value: any) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Documento sem objeto de dados válido.");
    return value;
  };
  try {
    return parseAIJson(response.text || "", validate);
  } catch (firstError) {
    const remaining = deadline - Date.now();
    if (remaining < 2_000) throw firstError;
    const repaired = await client.models.generateContent({
      model,
      contents: [{ role: "user", parts: [{ text:
        "Corrija somente a estrutura JSON da extração. Não invente, complete ou altere nenhum dado do documento. Retorne apenas JSON válido.\nErro de parser: "
        + String((firstError as Error)?.message || firstError).slice(0, 500)
        + "\nResposta original:\n" + String(response.text || "").slice(0, 20_000)
      }] }],
      config: {
        responseMimeType: "application/json",
        temperature: 0,
        maxOutputTokens,
        abortSignal: AbortSignal.timeout(Math.min(8_000, remaining)),
      },
    });
    return parseAIJson(repaired.text || "", validate);
  }
}

// ============ TECHNICAL DRAWING: OCR / visual extraction for quotes ============
app.post("/api/ai/technical-drawing-extract", requireFirebaseAuth, requireQuoteRole, rateLimitByUser("budget-items", 12, 60_000), async (req, res) => {
  try {
    const { data, mimeType, fileName } = req.body || {};
    const allowedMimeTypes = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
    if (typeof data !== "string" || !data || data.length > 14_000_000) return res.status(400).json({ error: "Envie um desenho de até 10 MB." });
    if (!allowedMimeTypes.includes(mimeType)) return res.status(415).json({ error: "Formato não suportado. Use PDF, JPG, PNG ou WEBP." });
    const prompt = "Analise este desenho técnico de esquadria, porta, janela, vidro, estrutura ou obra. Extraia somente o que estiver legível no documento. Responda JSON com: summary (resumo fiel), extractedText (texto técnico legível), dimensions (array de objetos {element, height, width, unit, quantity}), materials (array de strings), components (array de strings), pendingQuestions (array de dúvidas causadas por dados ausentes/ilegíveis). Não converta unidades sem informar a conversão; não deduza medidas, quantidades, materiais ou especificações que não estejam indicados. Se um campo não estiver legível, deixe-o vazio ou null e explique em pendingQuestions.";
    const parsed = await extractFinancialDocument(data, mimeType, String(fileName || "desenho-tecnico"), prompt, 3000);
    return res.json({
      summary: String(parsed.summary || "").slice(0, 3000),
      extractedText: String(parsed.extractedText || "").slice(0, 10000),
      dimensions: Array.isArray(parsed.dimensions) ? parsed.dimensions.slice(0, 100) : [],
      materials: Array.isArray(parsed.materials) ? parsed.materials.slice(0, 100).map((x: any) => String(x).slice(0, 300)) : [],
      components: Array.isArray(parsed.components) ? parsed.components.slice(0, 150).map((x: any) => String(x).slice(0, 300)) : [],
      pendingQuestions: Array.isArray(parsed.pendingQuestions) ? parsed.pendingQuestions.slice(0, 30).map((x: any) => String(x).slice(0, 500)) : [],
    });
  } catch (error: any) {
    console.error("[TECHNICAL_DRAWING_EXTRACT] failed", { message: String(error?.message || error).slice(0, 1000) });
    return res.status(Number(error?.statusCode) || 502).json({ error: "Não foi possível ler o desenho técnico. O arquivo continuará disponível como anexo; confira os dados manualmente." });
  }
});

// ============ FINANCIAL AI: Extraer datos de boleto ============
app.post("/api/ai/financial-extract", requireFirebaseAuth, requireFinanceRole, rateLimitByUser("financial-ai", 8, 60_000), async (req, res) => {
  try {
    const { data, mimeType, fileName } = req.body || {};
    const allowedMimeTypes = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
    if (typeof data !== "string" || !data || data.length > 14_000_000) return res.status(400).json({ error: "Envie um documento de até 10 MB." });
    if (!allowedMimeTypes.includes(mimeType)) return res.status(415).json({ error: "Formato não suportado. Use PDF, JPG, PNG ou WEBP." });
    const prompt = "Analise este boleto ou conta a pagar brasileira. Extraia somente dados visíveis, sem inventar. Responda APENAS JSON válido: { \"beneficiary\":\"\", \"cnpj\":\"\", \"amount\":0, \"dueDate\":\"YYYY-MM-DD\", \"digitableLine\":\"\", \"description\":\"\" }. Se algum dado não estiver legível, use string vazia ou zero.";
    const parsed = await extractFinancialDocument(data, mimeType, String(fileName || "documento"), prompt, 1800);
    return res.json({
      beneficiary: String(parsed.beneficiary || "").slice(0, 180),
      cnpj: String(parsed.cnpj || "").replace(/\D/g, "").slice(0, 14),
      amount: Math.max(0, Number(parsed.amount) || 0),
      dueDate: String(parsed.dueDate || "").slice(0, 10),
      digitableLine: String(parsed.digitableLine || "").replace(/[^0-9. ]/g, "").slice(0, 80),
      description: String(parsed.description || "Boleto bancário").slice(0, 300),
      extractedBy: "Vercel AI Gateway",
    });
  } catch (err: any) {
    console.error("Financial AI error:", err?.message || err);
    return res.status(422).json({ error: "Não foi possível interpretar o documento com segurança. Revise a imagem ou preencha manualmente." });
  }
});

// ============ COMPRAS: leitura inteligente de documentos ============
app.post("/api/ai/purchase-extract", requireFirebaseAuth, requireFinanceRole, rateLimitByUser("purchase-ai", 8, 60_000), async (req, res) => {
  try {
    const { storageUrl, mimeType, fileName } = req.body || {};
    const user = res.locals.firebaseUser as { uid?: string };
    if (typeof storageUrl !== "string" || !storageUrl || !user.uid) return res.status(400).json({ error: "Envie a referência do documento armazenado." });
    const bucket = String(firebaseConfig.storageBucket || "");
    let parsedUrl: URL;
    try { parsedUrl = new URL(storageUrl); } catch { return res.status(400).json({ error: "Referência de arquivo inválida." }); }
    const expectedPrefix = `/v0/b/${bucket}/o/${encodeURIComponent("purchases/" + user.uid + "/")}`;
    if (parsedUrl.protocol !== "https:" || parsedUrl.hostname !== "firebasestorage.googleapis.com" || !parsedUrl.pathname.startsWith(expectedPrefix) || parsedUrl.searchParams.get("alt") !== "media" || !parsedUrl.searchParams.get("token")) {
      return res.status(403).json({ error: "O documento não pertence à área financeira da sua conta." });
    }
    const fileResponse = await fetch(parsedUrl.toString(), { signal: AbortSignal.timeout(20000) });
    if (!fileResponse.ok) throw new Error(`Falha ao baixar documento do Storage (HTTP ${fileResponse.status}).`);
    const contentType = (fileResponse.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (contentType !== mimeType) throw new Error("O tipo do arquivo armazenado não corresponde ao arquivo enviado.");
    const fileBuffer = Buffer.from(await fileResponse.arrayBuffer());
    if (!fileBuffer.length || fileBuffer.length > 10 * 1024 * 1024) return res.status(413).json({ error: "O documento deve ter até 10 MB." });
    const data = fileBuffer.toString("base64");
    const allowed = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
    if (!allowed.includes(mimeType)) return res.status(415).json({ error: "Formato não suportado. Use PDF, JPG, PNG ou WEBP." });
    const prompt = "Você é um analista financeiro e fiscal brasileiro. Leia a nota fiscal, boleto, recibo, orçamento ou documento de compra. Extraia apenas dados visíveis, sem inventar. Responda APENAS JSON válido: { \"documentType\":\"nfe|danfe|supplier_quote|purchase_order|boleto|receipt|other\", \"supplierName\":\"\", \"supplierCnpj\":\"\", \"documentNumber\":\"\", \"accessKey\":\"\", \"issueDate\":\"YYYY-MM-DD\", \"dueDate\":\"YYYY-MM-DD\", \"currency\":\"BRL\", \"total\":0, \"tax\":0, \"description\":\"\", \"digitableLine\":\"\", \"barcode\":\"\", \"payerName\":\"\", \"payerCnpj\":\"\", \"items\":[{\"description\":\"\",\"sku\":\"\",\"quantity\":1,\"unit\":\"un\",\"unitPrice\":0,\"total\":0}], \"confidence\":\"high|medium|low\", \"warnings\":[] }. Use string vazia, zero ou lista vazia quando ausente. Não confunda CNPJ do emitente com destinatário/pagador. Valores em reais. Limite itens a 100. Arquivo: " + String(fileName || "").slice(0, 120);
    const parsed = await extractFinancialDocument(data, mimeType, String(fileName || "documento"), prompt, 5000);
    if (!parsed || typeof parsed !== "object") throw new Error("A IA não retornou dados estruturados.");
    parsed.documentType = String(parsed.documentType || "other");
    parsed.supplierName = String(parsed.supplierName || "").slice(0, 180);
    parsed.supplierCnpj = String(parsed.supplierCnpj || "").replace(/\D/g, "").slice(0, 14);
    parsed.documentNumber = String(parsed.documentNumber || "").slice(0, 80);
    parsed.accessKey = String(parsed.accessKey || "").replace(/\D/g, "").slice(0, 44);
    parsed.issueDate = String(parsed.issueDate || "").slice(0, 10);
    parsed.dueDate = String(parsed.dueDate || "").slice(0, 10);
    parsed.total = Math.max(0, Number(parsed.total) || 0);
    parsed.tax = Math.max(0, Number(parsed.tax) || 0);
    parsed.description = String(parsed.description || "").slice(0, 300);
    parsed.digitableLine = String(parsed.digitableLine || "").replace(/[^0-9. ]/g, "").slice(0, 80);
    parsed.barcode = String(parsed.barcode || "").replace(/\D/g, "").slice(0, 48);
    parsed.payerName = String(parsed.payerName || "").slice(0, 180);
    parsed.payerCnpj = String(parsed.payerCnpj || "").replace(/\D/g, "").slice(0, 14);
    parsed.items = Array.isArray(parsed.items) ? parsed.items.slice(0, 100).map((item: any) => ({
      description: String(item.description || "").slice(0, 300), sku: String(item.sku || "").slice(0, 80),
      quantity: Math.max(0, Number(item.quantity) || 0), unit: String(item.unit || "un").slice(0, 20),
      unitPrice: Math.max(0, Number(item.unitPrice) || 0), total: Math.max(0, Number(item.total) || 0),
    })) : [];
    parsed.warnings = Array.isArray(parsed.warnings) ? parsed.warnings.map((warning: any) => String(warning).slice(0, 240)).slice(0, 20) : [];
    parsed.confidence = ["high", "medium", "low"].includes(parsed.confidence) ? parsed.confidence : "low";
    return res.json(parsed);
  } catch (error: any) {
    const requestId = String(req.headers["x-vercel-id"] || req.headers["x-request-id"] || "");
    const status = Number(error?.statusCode || 422);
    console.error("[PURCHASE_EXTRACT] failed", { requestId, code: error?.code || "PURCHASE_EXTRACT_FAILED", status, message: String(error?.message || error).slice(0, 1200), stack: error?.stack });
    return res.status(status >= 400 && status < 600 ? status : 422).json({ error: String(error?.message || "Não foi possível interpretar o documento."), code: error?.code || "PURCHASE_EXTRACT_FAILED", requestId });
  }
});

// ============ Mercado Pago: PIX real e link de pagamento ============
function mercadoPagoToken() {
  return process.env.MERCADO_PAGO_ACCESS_TOKEN || process.env.MP_ACCESS_TOKEN;
}

app.get("/api/payments/config-status", (_req, res) => {
  const token = mercadoPagoToken();
  return res.json({
    configured: Boolean(token),
    provider: "Mercado Pago",
    pixEnabled: Boolean(token),
    cardCheckoutEnabled: Boolean(token),
    credentialsLocation: "server_environment",
  });
});

app.post("/api/payments/pix", requireFirebaseAuth, requireFinanceRole, rateLimitByUser("payment-pix", 5, 60_000), async (req, res) => {
  try {
    const token = mercadoPagoToken();
    if (!token) return res.status(503).json({ error: "Integração Mercado Pago não configurada no servidor. Configure MERCADO_PAGO_ACCESS_TOKEN nas variáveis de ambiente do Vercel." });
    const amount = Number(req.body?.amount);
    const description = String(req.body?.description || "").trim().slice(0, 250);
    const payerEmail = String(req.body?.payerEmail || "").trim();
    const externalReference = String(req.body?.payableId || "").trim().slice(0, 100);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) return res.status(400).json({ error: "Valor de cobrança inválido." });
    if (!description) return res.status(400).json({ error: "Descrição obrigatória." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payerEmail)) return res.status(400).json({ error: "Informe um e-mail válido do pagador para gerar o PIX." });

    const response = await fetch("https://api.mercadopago.com/v1/payments", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Idempotency-Key": `anacleto-pix-${externalReference || "charge"}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      },
      body: JSON.stringify({
        transaction_amount: Math.round(amount * 100) / 100,
        description,
        payment_method_id: "pix",
        external_reference: externalReference || undefined,
        payer: { email: payerEmail },
      }),
    });
    const payment = await response.json();
    if (!response.ok) {
      console.error("Mercado Pago PIX API error:", response.status, payment?.message || payment?.error);
      return res.status(response.status >= 400 && response.status < 500 ? 422 : 502).json({ error: payment?.message || "Não foi possível gerar a cobrança PIX no Mercado Pago.", details: payment?.cause?.[0]?.description });
    }
    const transaction = payment?.point_of_interaction?.transaction_data;
    if (!transaction?.qr_code || !transaction?.qr_code_base64) {
      return res.status(502).json({ error: "O Mercado Pago não retornou os dados do QR Code PIX." });
    }
    return res.json({
      paymentId: String(payment.id),
      status: payment.status,
      qrCode: `data:image/png;base64,${transaction.qr_code_base64}`,
      copyPaste: transaction.qr_code,
      ticketUrl: transaction.ticket_url || "",
    });
  } catch (err: any) {
    console.error("Mercado Pago PIX error:", err?.message || err);
    return res.status(500).json({ error: "Falha ao comunicar com o Mercado Pago." });
  }
});

app.post("/api/payments/mercado-pago-link", requireFirebaseAuth, requireFinanceRole, rateLimitByUser("payment-link", 5, 60_000), async (req, res) => {
  try {
    const token = mercadoPagoToken();
    if (!token) return res.status(503).json({ error: "Integração Mercado Pago não configurada no servidor. Configure MERCADO_PAGO_ACCESS_TOKEN nas variáveis de ambiente do Vercel." });
    const amount = Number(req.body?.amount);
    const description = String(req.body?.description || "").trim().slice(0, 250);
    const payerEmail = String(req.body?.payerEmail || "").trim();
    const externalReference = String(req.body?.payableId || "").trim().slice(0, 100);
    const payerName = String(req.body?.payerName || "").trim().slice(0, 120);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) return res.status(400).json({ error: "Valor de cobrança inválido." });
    if (!description) return res.status(400).json({ error: "Descrição obrigatória." });
    if (payerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payerEmail)) return res.status(400).json({ error: "E-mail do pagador inválido." });

    const baseUrl = (process.env.APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "")).replace(/\/$/, "");
    const preferenceBody: any = {
      items: [{ id: externalReference || "anacleto-charge", title: description, quantity: 1, currency_id: "BRL", unit_price: Math.round(amount * 100) / 100 }],
      external_reference: externalReference || undefined,
      statement_descriptor: "ANACLETO",
      metadata: { source: "anacleto", payable_id: externalReference || "" },
    };
    if (payerEmail) preferenceBody.payer = { email: payerEmail, name: payerName || undefined };
    if (baseUrl) {
      preferenceBody.back_urls = { success: `${baseUrl}/?payment=success`, pending: `${baseUrl}/?payment=pending`, failure: `${baseUrl}/?payment=failure` };
    }
    const response = await fetch("https://api.mercadopago.com/checkout/preferences", {
      method: "POST",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(preferenceBody),
    });
    const preference = await response.json();
    if (!response.ok) {
      console.error("Mercado Pago preference API error:", response.status, preference?.message || preference?.error);
      return res.status(response.status >= 400 && response.status < 500 ? 422 : 502).json({ error: preference?.message || "Não foi possível criar o link de pagamento.", details: preference?.cause?.[0]?.description });
    }
    const initPoint = preference.init_point || preference.sandbox_init_point;
    if (!initPoint) return res.status(502).json({ error: "O Mercado Pago não retornou o link de checkout." });
    return res.json({ preferenceId: preference.id, paymentUrl: initPoint });
  } catch (err: any) {
    console.error("Mercado Pago preference error:", err?.message || err);
    return res.status(500).json({ error: "Falha ao comunicar com o Mercado Pago." });
  }
});

app.post("/api/payments/webhook", async (req, res) => {
  // Acknowledgement only. Reconciliation/signature verification should be configured
  // before this endpoint is used to update financial records automatically.
  console.info("Mercado Pago webhook received", req.query?.type || req.body?.type || "unknown");
  return res.status(200).json({ received: true });
});

export default app;
