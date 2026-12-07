import React, { useEffect, useMemo, useRef, useState } from "react";
import { addDoc, collection, doc, getDoc, getDocs, limit, onSnapshot, orderBy, query, serverTimestamp, startAfter, updateDoc } from "firebase/firestore";
import { Sparkles, Trash2, Save, FileText, Loader2, UploadCloud, ScanLine, X } from "lucide-react";
import { auth, db, storage } from "../../firebase";
import { getDownloadURL, ref as storageRef, uploadBytes } from "firebase/storage";
import { useToast } from "../ToastContext";

type Item = { id: string; description: string; quantity: number; unitPrice: number; sku?: string; catalogItemId?: string; supplier?: string; category?: string; priceSource?: string; notes?: string };
type TechnicalDrawingAttachment = { name: string; url: string; path: string; mimeType: string; size: number; extractedSummary?: string; extractedText?: string };
type Saved = { id: string; clientName: string; request?: string; language?: string; productType?: string; items: Item[]; subtotal?: number; laborPercent?: number; laborAmount?: number; total: number; status: string; pendingQuestions?: string[]; visitRequired?: boolean; visitReason?: string; notes?: string; technicalDrawing?: TechnicalDrawingAttachment };

const PRODUCT_TYPE_GROUPS = [
  { label: "Janelas", options: ["Janela de correr", "Janela de abrir", "Janela basculante", "Janela maxim-ar", "Janela guilhotina", "Janela pivotante", "Janela fixa", "Janela camarão", "Janela integrada com persiana"] },
  { label: "Portas", options: ["Porta de correr", "Porta de abrir", "Porta pivotante", "Porta camarão", "Porta sanfonada", "Porta balcão", "Porta veneziana", "Porta com vidro"] },
  { label: "Banheiros", options: ["Box de banheiro frontal", "Box de banheiro de canto", "Box de banheiro articulado", "Box de banheiro até o teto", "Espelho com estrutura de alumínio"] },
  { label: "Fachadas e divisórias", options: ["Fachada de vidro", "Pele de vidro", "Fachada glazing", "Divisória de ambiente", "Fechamento de varanda", "Envidraçamento de sacada", "Vitrine comercial"] },
  { label: "Estruturas e áreas externas", options: ["Guarda-corpo", "Corrimão", "Cobertura de vidro", "Pergolado de alumínio", "Portão de alumínio", "Grade de alumínio", "Cerca de alumínio"] },
  { label: "Reformas e construção", options: ["Reforma residencial", "Reforma comercial", "Construção civil", "Piscina", "Churrasqueira", "Lareira e chaminé", "Pergolado de madeira", "Estrutura de madeira", "Madeira laminada colada (MLC)", "Deck e área externa", "Cobertura e telhado", "Muros e calçadas", "Projeto completo sob medida"] },
  { label: "Complementos", options: ["Tela mosquiteira", "Persiana integrada", "Brise", "Painel ripado de alumínio", " Veneziana fixa", "Estrutura especial sob medida"] },
] as const;

export default function SmartBudgetModule({ initialBudgetId, hideHistory = false }: { initialBudgetId?: string; hideHistory?: boolean }) {
  const { showToast } = useToast();
  const [client, setClient] = useState("");
  const [request, setRequest] = useState("");
  const [language, setLanguage] = useState("pt");
  const [productType, setProductType] = useState("Outro / sob medida");
  const [items, setItems] = useState<Item[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<string[]>([]);
  const [visitRequired, setVisitRequired] = useState(false);
  const [visitReason, setVisitReason] = useState("");
  const [aiNotes, setAiNotes] = useState("");
  const [history, setHistory] = useState<Saved[]>([]);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [loadingHistoryMore, setLoadingHistoryMore] = useState(false);
  const historyCursorRef = useRef<any>(null);
  const historyPagesLoadedRef = useRef(1);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [laborPercent, setLaborPercent] = useState(100);
  const [technicalDrawing, setTechnicalDrawing] = useState<TechnicalDrawingAttachment | null>(null);
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [attachmentStatus, setAttachmentStatus] = useState("");

  useEffect(() => {
    if (hideHistory) return;
    historyCursorRef.current = null;
    historyPagesLoadedRef.current = 1;
    setHistory([]);
    setHistoryHasMore(false);
    return onSnapshot(query(collection(db, "smart_budgets"), orderBy("createdAt", "desc"), limit(300)), (snap) => {
      const incoming = snap.docs.map((d) => ({ id: d.id, ...d.data() } as Saved));
      if (historyPagesLoadedRef.current === 1) {
        historyCursorRef.current = snap.docs[snap.docs.length - 1] || null;
        setHistoryHasMore(snap.size >= 300);
      }
      setHistory((current) => {
        const merged = new Map(current.map((item) => [item.id, item]));
        incoming.forEach((item) => merged.set(item.id, item));
        const dateValue = (value: any) => value?.toDate ? value.toDate().getTime() : new Date(value || 0).getTime();
        return [...merged.values()].sort((x: any, y: any) => dateValue(y.createdAt) - dateValue(x.createdAt));
      });
    }, (e) => setError("Não foi possível carregar o histórico: " + e.message));
  }, [hideHistory]);
  useEffect(() => {
    if (!initialBudgetId) return;
    let active = true;
    void getDoc(doc(db, "smart_budgets", initialBudgetId)).then((snap) => {
      if (!active || !snap.exists()) return;
      const data = snap.data() as any;
      setClient(data.clientName || "");
      setRequest(data.request || "");
      setLanguage(data.language || "pt");
      setProductType(data.productType || "Outro / sob medida");
      setItems(Array.isArray(data.items) ? data.items : []);
      setPendingQuestions(Array.isArray(data.pendingQuestions) ? data.pendingQuestions : []);
      setVisitRequired(data.visitRequired === true || data.requiresTechnicalVisit === true);
      setVisitReason(String(data.visitReason || ""));
      setAiNotes(String(data.notes || ""));
      setTechnicalDrawing(data.technicalDrawing || null);
      setLaborPercent(Number.isFinite(Number(data.laborPercent ?? data.labor?.percentage)) ? Number(data.laborPercent ?? data.labor?.percentage) : 100);
      setEditingId(snap.id);
      setError("");
    }).catch((e) => { if (active) setError("Não foi possível abrir o orçamento inteligente: " + e.message); });
    return () => { active = false; };
  }, [initialBudgetId]);

  const confirmedSubtotal = useMemo(() => items.filter(item => item.priceSource === "catalog").reduce((sum, item) => sum + Math.max(0, item.quantity) * Math.max(0, item.unitPrice), 0), [items]);
  const estimatedSubtotal = useMemo(() => items.filter(item => item.priceSource !== "catalog" && item.unitPrice > 0).reduce((sum, item) => sum + Math.max(0, item.quantity) * Math.max(0, item.unitPrice), 0), [items]);
  const subtotal = confirmedSubtotal + estimatedSubtotal;
  const laborAmount = useMemo(() => subtotal * Math.max(0, Math.min(300, laborPercent)) / 100, [subtotal, laborPercent]);
  const total = subtotal + laborAmount;
  const pendingPriceCount = items.filter((item) => item.priceSource !== "catalog").length;
  const pendingQuantityCount = items.filter((item) => !Number.isFinite(item.quantity) || item.quantity <= 0).length;
  const generate = async () => {
    if (busy) return;
    if (!request.trim()) { setError("Descreva o pedido do cliente."); return; }
    setBusy(true); setError("");
    try {
      const user = auth.currentUser;
      if (!user) throw Error("Entre na sua conta.");
      const requestId = crypto.randomUUID();
      const response = await fetch("/api/ai/budget-items", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + await user.getIdToken(),
          "X-Request-ID": requestId,
        },
        body: JSON.stringify({ prompt: `Tipo de produto: ${productType}. ${request}`, productType, language }),
        signal: AbortSignal.timeout(55_000),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw Error(data?.error || "Falha ao gerar com IA.");
      const questions = Array.isArray(data?.pendingQuestions) ? data.pendingQuestions.map((q: any) => String(q || "").trim()).filter(Boolean) : [];
      const requiresVisit = data?.visitRequired === true;
      if (!Array.isArray(data?.items) || (!data.items.length && !questions.length && !requiresVisit)) throw Error("A IA não retornou itens nem pendências suficientes para criar um rascunho.");
      const next = data.items.map((x: any) => ({ id: crypto.randomUUID(), description: String(x.description || ""), quantity: Number(x.qty), unitPrice: x.priceSource === "catalog" && Number.isFinite(Number(x.price)) && Number(x.price) > 0 ? Number(x.price) : 0, sku: String(x.sku || ""), catalogItemId: String(x.catalogItemId || ""), supplier: String(x.supplier || ""), category: String(x.category || ""), priceSource: x.priceSource === "catalog" && Number(x.price) > 0 ? "catalog" : "pending", notes: [String(x.notes || ""), Number(x.qty) <= 0 ? "Quantidade não informada; completar antes da proposta comercial." : ""].filter(Boolean).join(" ") }));
      if (next.some((x: Item) => !x.description || !Number.isFinite(x.quantity) || x.quantity < 0)) throw Error("A IA retornou dados inválidos.");
      setItems(next);
      setPendingQuestions(questions);
      setVisitRequired(requiresVisit);
      setVisitReason(String(data.visitReason || ""));
      setAiNotes(String(data.notes || ""));
      showToast("Rascunho provisório gerado. Confira as perguntas e os dados pendentes.", "success");
    } catch (e) {
      const message = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")
        ? "A geração excedeu o tempo limite. O servidor não confirmou o resultado; tente novamente em instantes."
        : e instanceof Error ? e.message : "Erro ao gerar orçamento.";
      setError(message);
    } finally { setBusy(false); }
  };
  const attachTechnicalDrawing = async (file?: File) => {
    if (!file || attachmentBusy) return;
    const allowed = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
    if (!allowed.includes(file.type)) { setError("Formato no compatible. Usa PDF, JPG, PNG o WEBP."); return; }
    if (file.size > 10 * 1024 * 1024) { setError("El dibujo técnico no puede superar 10 MB."); return; }
    const user = auth.currentUser;
    if (!user) { setError("Inicia sesión para adjuntar el dibujo técnico."); return; }
    setAttachmentBusy(true); setError(""); setAttachmentStatus("Subiendo dibujo técnico...");
    try {
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-120);
      const path = `smart-budgets/${user.uid}/${crypto.randomUUID()}-${safeName}`;
      const objectRef = storageRef(storage, path);
      await uploadBytes(objectRef, file, { contentType: file.type });
      const url = await getDownloadURL(objectRef);
      const attachment: TechnicalDrawingAttachment = { name: file.name, url, path, mimeType: file.type, size: file.size };
      setTechnicalDrawing(attachment);
      setAttachmentStatus("Anexo guardado. Leyendo medidas y especificaciones...");
      try {
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        let binary = "";
        const chunkSize = 0x8000;
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
        }
        const response = await fetch("/api/ai/technical-drawing-extract", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + await user.getIdToken() },
          body: JSON.stringify({ data: btoa(binary), mimeType: file.type, fileName: file.name }),
          signal: AbortSignal.timeout(50_000),
        });
        const extracted = await response.json().catch(() => null);
        if (!response.ok) throw new Error(extracted?.error || "No se pudo leer el dibujo.");
        const summary = [extracted?.summary, extracted?.extractedText, ...(Array.isArray(extracted?.dimensions) ? extracted.dimensions.map((d: any) => `${d.element || "Elemento"}: altura ${d.height || "pendiente"} × ancho ${d.width || "pendiente"} ${d.unit || ""}; cantidad ${d.quantity ?? "pendiente"}`) : []), ...(Array.isArray(extracted?.materials) ? ["Materiales visibles: " + extracted.materials.join(", ")] : []), ...(Array.isArray(extracted?.components) ? ["Componentes visibles: " + extracted.components.join(", ")] : [])].filter(Boolean).join("\\n");
        if (summary) {
          setRequest(current => [current.trim(), "Datos leídos del dibujo técnico (verificar antes de cotizar):", summary].filter(Boolean).join("\\n\\n"));
          setTechnicalDrawing(current => current ? { ...current, extractedSummary: String(extracted?.summary || ""), extractedText: summary } : current);
        }
        const questions = Array.isArray(extracted?.pendingQuestions) ? extracted.pendingQuestions.map((q: any) => String(q)) : [];
        if (questions.length) setPendingQuestions(current => [...new Set([...current, ...questions])]);
        setAttachmentStatus("Dibujo adjuntado y leído. Verifica las medidas antes de generar el presupuesto.");
        showToast("Dibujo técnico adjuntado y analizado. Confirma las medidas antes de cotizar.", "success");
      } catch (scanError: any) {
        setAttachmentStatus("Dibujo adjuntado; lectura automática no disponible. Puedes continuar con la revisión manual.");
        showToast("El archivo quedó adjuntado; no fue posible extraer sus datos automáticamente.", "warning");
      }
    } catch (uploadError: any) {
      setAttachmentStatus("");
      setError(uploadError instanceof Error ? uploadError.message : "No se pudo adjuntar el dibujo técnico.");
    } finally { setAttachmentBusy(false); }
  };
  const save = async () => {
    if (!items.length && !pendingQuestions.length && !visitRequired) { setError("Não há itens nem pendências para salvar."); return; }
    setSaving(true);
    try {
      const user = auth.currentUser;
      if (!user) throw Error("Sessão expirada.");
      const payload = { clientName: client.trim() || "Cliente não informado", request, language, productType, items, pendingQuestions, visitRequired, requiresTechnicalVisit: visitRequired, visitReason, notes: aiNotes, technicalDrawing, confirmedSubtotal, estimatedSubtotal, subtotal, laborPercent, laborAmount, labor: { description: "Mão de obra", percentage: laborPercent, basis: "materials", amount: laborAmount, priceSource: "estimated" }, total, preliminaryTotal: total, currency: "BRL", status: "draft", workflow: "smart_ai", updatedAt: serverTimestamp() };
      if (editingId) await updateDoc(doc(db, "smart_budgets", editingId), payload);
      else await addDoc(collection(db, "smart_budgets"), { ...payload, createdBy: user.uid, createdAt: serverTimestamp() });
      setEditingId(null); setItems([]); setPendingQuestions([]); setVisitRequired(false); setVisitReason(""); setAiNotes(""); setTechnicalDrawing(null); setAttachmentStatus(""); setRequest(""); setClient(""); setLaborPercent(100);
      showToast(editingId ? "Orçamento inteligente atualizado." : "Orçamento inteligente salvo.", "success");
    } catch (e) { setError(e instanceof Error ? e.message : "Falha ao salvar."); }
    finally { setSaving(false); }
  };
  const loadMoreHistory = async () => {
    if (!historyHasMore || !historyCursorRef.current || loadingHistoryMore) return;
    setLoadingHistoryMore(true);
    setError("");
    try {
      const snap = await getDocs(query(collection(db, "smart_budgets"), orderBy("createdAt", "desc"), startAfter(historyCursorRef.current), limit(300)));
      if (snap.docs.length) {
        historyCursorRef.current = snap.docs[snap.docs.length - 1];
        historyPagesLoadedRef.current += 1;
        const incoming = snap.docs.map((d) => ({ id: d.id, ...d.data() } as Saved));
        setHistory((current) => {
          const merged = new Map(current.map((item) => [item.id, item]));
          incoming.forEach((item) => merged.set(item.id, item));
          const dateValue = (value: any) => value?.toDate ? value.toDate().getTime() : new Date(value || 0).getTime();
          return [...merged.values()].sort((x: any, y: any) => dateValue(y.createdAt) - dateValue(x.createdAt));
        });
      }
      setHistoryHasMore(snap.size >= 300);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Não foi possível carregar mais orçamentos.");
    } finally { setLoadingHistoryMore(false); }
  };

  const patch = (id: string, value: Partial<Item>) => setItems((current) => current.map((item) => item.id === id ? { ...item, ...value } : item));

  return <main className="mx-auto max-w-6xl space-y-6">
    <header className="rounded-2xl border bg-white p-6 shadow-sm dark:bg-slate-900"><div className="flex items-center gap-3"><Sparkles className="h-7 w-7 text-violet-700"/><div><h1 className="text-xl font-bold">Orçamento Inteligente</h1><p className="text-sm text-slate-500">Descreva o pedido; revise os componentes e os preços sugeridos antes de enviar.</p></div></div></header>
    <section className="space-y-4 rounded-2xl border bg-white p-5 dark:bg-slate-900"><div className="flex items-center justify-between"><h2 className="font-bold">Solicitação do cliente</h2>{editingId && <span className="text-xs font-semibold text-blue-700">Editando orçamento salvo</span>}</div><div className="grid gap-3 sm:grid-cols-2"><label className="text-sm">Cliente<input value={client} onChange={(e)=>setClient(e.target.value)} className="mt-1 w-full rounded-lg border p-2 dark:bg-slate-950" placeholder="Nome do cliente"/></label><label className="text-sm">Idioma<select value={language} onChange={(e)=>setLanguage(e.target.value)} className="mt-1 w-full rounded-lg border p-2 dark:bg-slate-950"><option value="pt">Português</option><option value="es">Español</option><option value="en">English</option></select></label></div><label className="block text-sm">Tipo de produto a fabricar<select value={productType} onChange={(e)=>setProductType(e.target.value)} className="mt-1 w-full rounded-lg border p-2 dark:bg-slate-950"><option>Outro / sob medida</option>{PRODUCT_TYPE_GROUPS.map((group)=><optgroup key={group.label} label={group.label}>{group.options.map((option)=><option key={option}>{option}</option>)}</optgroup>)}</select><span className="mt-1 block text-xs text-slate-500">Escolha a tipologia principal. Para pedidos com vários produtos, detalhe cada um na descrição.</span></label><div className="rounded-xl border border-dashed border-slate-300 p-4 dark:border-slate-700"><div className="flex flex-wrap items-center justify-between gap-3"><div><p className="font-semibold text-sm">Desenho técnico / croqui / projeto</p><p className="text-xs text-slate-500">Anexe um PDF ou imagem gerada por outra IA ou digitalizada. O sistema tenta ler medidas e especificações, sem presumir dados ausentes.</p></div><label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm font-semibold"><UploadCloud className="h-4 w-4"/>{attachmentBusy ? "Processando..." : "Anexar desenho"}<input type="file" accept="application/pdf,image/jpeg,image/png,image/webp" className="hidden" disabled={attachmentBusy} onChange={(e)=>{void attachTechnicalDrawing(e.target.files?.[0]);e.currentTarget.value="";}}/></label></div>{technicalDrawing&&<div className="mt-3 flex items-center justify-between gap-3 rounded-lg bg-slate-50 p-3 text-sm dark:bg-slate-800"><div className="min-w-0"><p className="truncate font-medium">{technicalDrawing.name}</p><a href={technicalDrawing.url} target="_blank" rel="noreferrer" className="text-xs text-blue-700 underline">Abrir anexo técnico</a></div><button type="button" onClick={()=>{setTechnicalDrawing(null);setAttachmentStatus("");}} aria-label="Remover anexo" className="rounded p-2 text-rose-600"><X className="h-4 w-4"/></button></div>}{attachmentStatus&&<p className="mt-2 flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300"><ScanLine className="h-4 w-4"/>{attachmentStatus}</p>}</div>
    <label className="block text-sm">Detalhes do pedido<textarea rows={6} value={request} onChange={(e)=>setRequest(e.target.value)} className="mt-1 w-full rounded-lg border p-3 dark:bg-slate-950" placeholder="Descreva medidas, materiais, acabamento, quantidades e serviços solicitados."/></label><button onClick={generate} disabled={busy} className="inline-flex items-center gap-2 rounded-lg bg-violet-700 px-4 py-2.5 font-bold text-white disabled:opacity-50">{busy?<Loader2 className="h-4 w-4 animate-spin"/>:<Sparkles className="h-4 w-4"/>}{busy?"Gerando...":"Gerar rascunho com IA"}</button><p className="text-xs text-slate-500">Os preços confirmados vêm do catálogo validado. Itens sem correspondência ou preço permanecem pendentes.</p>{error&&<p role="alert" className="text-sm text-rose-600">{error}</p>}</section>
    {(items.length>0 || pendingQuestions.length>0 || visitRequired || aiNotes)&&<section className="space-y-4 rounded-2xl border bg-white p-5 dark:bg-slate-900"><div className="flex justify-between"><h2 className="font-bold">Revisão do rascunho · {items.length} itens</h2><b>{total.toLocaleString("pt-BR",{style:"currency",currency:"BRL"})}</b></div>{aiNotes && <p className="rounded-lg bg-slate-50 p-3 text-sm text-slate-700 dark:bg-slate-800 dark:text-slate-200">{aiNotes}</p>}{visitRequired && <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">Visita técnica pendente: {visitReason || "A execução depende de avaliação presencial."}</p>}{pendingQuestions.length>0 && <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"><strong>Perguntas pendentes para fechar o orçamento</strong><ul className="mt-2 list-disc space-y-1 pl-5">{pendingQuestions.map((question,index)=><li key={index}>{question}</li>)}</ul></div>}{items.length===0 && <p className="rounded-lg border border-dashed p-3 text-sm text-slate-600">Ainda não há itens definidos com segurança. Este rascunho pode ser salvo, mas não pode ser convertido em proposta comercial até identificar os itens e quantidades.</p>}{items.map((item)=><div key={item.id} className="grid gap-2 border-t pt-3 sm:grid-cols-[1fr_100px_140px_auto]"><label className="text-xs">Descrição<input value={item.description} onChange={(e)=>patch(item.id,{description:e.target.value})} className="mt-1 w-full rounded border p-2 text-sm dark:bg-slate-950"/></label><label className="text-xs">Quantidade<input type="number" min="0" step="0.01" value={item.quantity} onChange={(e)=>patch(item.id,{quantity:Number(e.target.value)})} className="mt-1 w-full rounded border p-2 text-sm dark:bg-slate-950"/></label><label className="text-xs">Preço unitário<input type="number" min="0" step="0.01" value={item.unitPrice} onChange={(e)=>patch(item.id,{unitPrice:Number(e.target.value),priceSource:Number(e.target.value)>0?"manual":"pending",notes:Number(e.target.value)>0?"Preço informado manualmente; requer validação por direção/Financeiro.":"Preço pendente de confirmação."})} className="mt-1 w-full rounded border p-2 text-sm dark:bg-slate-950"/></label><button onClick={()=>setItems((current)=>current.filter((x)=>x.id!==item.id))} aria-label="Remover item" className="self-end rounded border p-2 text-rose-600"><Trash2 className="h-4 w-4"/></button><p className="sm:col-span-4 text-xs text-amber-700">{item.priceSource==="catalog"?"Preço confirmado no catálogo":item.priceSource==="manual"?"Preço informado manualmente":"Preço pendente de confirmação"} {item.notes}</p></div>)}<div className="flex flex-wrap items-end justify-between gap-3 border-t pt-3"><div><label className="block text-xs font-semibold">Mão de obra (% sobre materiais)<input type="number" min="0" max="300" step="1" value={laborPercent} onChange={(e)=>setLaborPercent(Math.max(0,Math.min(300,Number(e.target.value)||0)))} className="mt-1 w-36 rounded border p-2 text-sm dark:bg-slate-950"/></label><p className="mt-1 text-xs text-slate-500">Mão de obra: {laborAmount.toLocaleString("pt-BR",{style:"currency",currency:"BRL"})}</p></div><div className="text-right text-sm"><p>Confirmado no catálogo: {confirmedSubtotal.toLocaleString("pt-BR",{style:"currency",currency:"BRL"})}</p><p>Estimado / manual: {estimatedSubtotal.toLocaleString("pt-BR",{style:"currency",currency:"BRL"})}</p><p>Mão de obra (estimada): {laborAmount.toLocaleString("pt-BR",{style:"currency",currency:"BRL"})}</p><p className="mt-1 text-base font-bold">Total preliminar: {total.toLocaleString("pt-BR",{style:"currency",currency:"BRL"})}</p>{pendingPriceCount>0&&<p className="mt-1 text-xs text-amber-700">{pendingPriceCount} item(ns) ainda sem preço confirmado; a aprovação final exige validação.</p>}{pendingQuantityCount>0&&<p className="mt-1 text-xs text-amber-700">{pendingQuantityCount} item(ns) com quantidade pendente; não podem seguir para proposta/fabricação.</p>}</div></div><button onClick={save} disabled={saving} className="inline-flex items-center gap-2 rounded-lg bg-emerald-700 px-4 py-2.5 font-bold text-white"><Save className="h-4 w-4"/>{saving?"Salvando...":editingId?"Atualizar orçamento":"Salvar orçamento inteligente"}</button></section>}
    {!hideHistory&&<section className="rounded-2xl border bg-white p-5 dark:bg-slate-900"><h2 className="mb-3 flex items-center gap-2 font-bold"><FileText className="h-5 w-5"/>Histórico de Orçamentos Inteligentes</h2>{historyHasMore&&<p role="status" className="mb-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">Há mais orçamentos no histórico. Carregue a próxima página para consultar registros anteriores.</p>}{!history.length?<p className="text-sm text-slate-500">Nenhum orçamento inteligente salvo.</p>:history.map((item)=><div key={item.id} className="flex justify-between gap-3 border-t py-3 text-sm"><div><b>{item.clientName||"Cliente não informado"}</b><p className="text-xs text-slate-500">{item.items?.length||0} itens · {item.status}</p></div><b>{Number(item.total||0).toLocaleString("pt-BR",{style:"currency",currency:"BRL"})}</b></div>)}{historyHasMore&&<button type="button" onClick={loadMoreHistory} disabled={loadingHistoryMore} className="mt-3 rounded-lg border px-4 py-2 text-sm font-semibold disabled:opacity-50">{loadingHistoryMore?"Carregando...":"Carregar mais orçamentos"}</button>}</section>}
  </main>;
}
