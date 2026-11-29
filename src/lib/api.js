import { db, ensureLocalSeed, getLocalRef, isCloudConfigured, setLocalRef } from "./db";
import { getSupabase } from "./supabase";
import { createClient } from "@supabase/supabase-js";
import { calculer, n, todayISO, uuid, F } from "./calcul";
import { codeClientCanonique, codesClientEquivalents, listeClientsCredit, referentielFromSeed, SEED_WASH_PACKS, SEED_WASH_SERVICES, SEED_WASH_PRICING, SEED_WASH_BAYS, SEED_SERVICES_ENTRETIEN, SEED_BAIES_ENTRETIEN } from "./seed";
import {
  genererNumeroProgramme,
  verifierEligibiliteDistribution,
  calculerSyntheseProgramme,
  STATUTS_PROGRAMME,
  MODES_GESTION_PROGRAMME,
} from "./programmes-bons";
import {
  TABLES_CLOUD_METIER,
  TABLES_META_METIER,
  TABLES_OPS_CLOUD,
  cloudTable,
  dexieTable,
  parseQueueMetierOp,
} from "./metier-sync";

export { isCloudConfigured };

/** Clés comparables pour une station (id `st-hann` et code `HANN`). */
export function stationKeys(station) {
  if (station == null || station === "") return [];
  const raw = String(station).trim();
  const keys = new Set();
  const add = (v) => {
    if (!v) return;
    keys.add(v);
    keys.add(v.toLowerCase());
    keys.add(v.toUpperCase());
  };
  add(raw);
  const noPrefix = raw.replace(/^st-/i, "");
  add(noPrefix);
  add(`st-${noPrefix.toLowerCase()}`);
  return [...keys];
}

export function rowMatchesStation(row, station, stations = []) {
  if (!station) return true;
  const sid = row?.station_id || row?.station || row?.station_code;
  if (!sid) return true;
  const filter = new Set(stationKeys(station));
  const found = (stations || []).find(
    (s) => stationKeys(s.id).some((k) => filter.has(k)) || stationKeys(s.code).some((k) => filter.has(k))
  );
  if (found) {
    stationKeys(found.id).forEach((k) => filter.add(k));
    stationKeys(found.code).forEach((k) => filter.add(k));
  }
  return stationKeys(sid).some((k) => filter.has(k));
}

async function stationsDuReferentiel() {
  try {
    const ref = await getLocalRef();
    return ref?.stations || [];
  } catch {
    return [];
  }
}

/** Index de fin max par pistolet (descentes multi-pompes ou anciennes mono-pompe). */
export function indexesMaxParPistolet(descentes) {
  const maxFin = {};
  for (const d of descentes || []) {
    const pompes =
      Array.isArray(d.pompes) && d.pompes.length > 0
        ? d.pompes
        : d.pistolet_code
          ? [{ pistolet_code: d.pistolet_code, index_fin: d.index_fin }]
          : [];
    for (const p of pompes) {
      const code = p.pistolet_code;
      if (!code) continue;
      const fin = n(p.index_fin);
      if (fin > (maxFin[code] || 0)) maxFin[code] = fin;
    }
  }
  return maxFin;
}

function totaux(r, ref) {
  const c = calculer(r, ref);
  return {
    ca_carburant: Math.round(c.caCarburant),
    ca_lubrifiant: Math.round(c.caLub),
    ca_gaz: Math.round(c.caGaz),
    ca_total: Math.round(c.caTotal),
    a_verser: Math.round(c.aVerser),
    total_versements: Math.round(c.bis),
    ecart_caisse: Math.round(c.ecart),
    depenses: Math.round(c.depenses),
    ca_lavage: Math.round(c.lavage),
    tickets: Math.round(c.tickets),
    remboursement: Math.round(c.remboursement),
    depots: Math.round(c.depots),
  };
}

export async function loadReferentiel() {
  const sb = getSupabase();
  if (sb) {
    try {
      const [{ data: stations }, { data: prix }, { data: pistolets }, { data: produits }, { data: categories }, { data: clients }, { data: cuves }] = await Promise.all([
        sb.from("stations").select("*").eq("actif", true),
        sb.from("prix_carburant").select("*"),
        sb.from("pistolets").select("*, stations(code)"),
        sb.from("produits").select("*").eq("actif", true).order("ordre"),
        sb.from("categories_depense").select("*"),
        sb.from("clients_credit").select("*").eq("actif", true),
        sb.from("cuves").select("*"),
      ]);
      if (stations?.length) {
        const pist = (pistolets || []).map((p) => ({ ...p, station_code: p.stations?.code }));
        const ref = {
          stations,
          prix: (prix || []).map((p) => ({ ...p, date_effet: p.date_effet })),
          pistolets: pist,
          produits,
          lubrifiants: (produits || []).filter((p) => p.famille === "LUBRIFIANT" || p.famille === "ACCESSOIRE"),
          gaz: (produits || []).filter((p) => p.famille === "GAZ"),
          categories: categories || [],
          clients: listeClientsCredit({ clients: clients || [] }),
          cuves: cuves || [],
        };
        await setLocalRef(ref);
        return ref;
      }
    } catch {
      /* offline: cache locale */
    }
  }
  return getLocalRef();
}

export async function listRapports(options = {}) {
  const limit = options.limit ?? 100;
  const page = options.page ?? 1;
  await ensureLocalSeed();
  let local = await db.rapports.orderBy("date").reverse().toArray();
  if (options.station) local = local.filter((r) => r.station === options.station);
  const sb = getSupabase();
  if (!sb) { local.total = local.length; local.pages = 1; return local; }
  try {
    const from = (page - 1) * limit;
    const { data, error, count } = await sb
      .from("rapports_journaliers")
      .select("*, stations(code, nom)", { count: "exact" })
      .order("date_rapport", { ascending: false })
      .range(from, from + limit - 1);
    if (error || !data) { local.total = local.length; local.pages = 1; return local; }
    const rows = data.map(rowToLocal);
    const cloudKeys = new Set(rows.map((r) => `${r.station}:${r.date}`));
    const pendings = local
      .filter((r) => !cloudKeys.has(`${r.station}:${r.date}`) && !rows.some((c) => c.id === r.id))
      .sort((a, b) => (a.date < b.date ? 1 : -1));
    const merged = page === 1 ? [...pendings, ...rows].slice(0, limit) : rows;
    merged.total = count ?? rows.length;
    merged.pages = Math.max(1, Math.ceil((count ?? rows.length) / limit));
    merged.page = page;
    merged.pending = pendings.length;
    return merged;
  } catch {
    local.total = local.length;
    local.pages = 1;
    return local;
  }
}

function rowToLocal(row) {
  const payload = row.payload || {};
  return {
    ...payload,
    id: row.id,
    station: row.stations?.code || payload.station,
    date: row.date_rapport,
    statut: row.statut,
    gerant: payload.gerant,
    gerant_id: row.gerant_id,
    motifRejet: row.motif_rejet || payload.motifRejet,
    commentaire: row.commentaire || payload.commentaire,
    client_uuid: row.client_uuid,
    maj_le: row.maj_le,
    ca_total: row.ca_total ?? payload.ca_total,
    ecart_caisse: row.ecart_caisse ?? payload.ecart_caisse,
    a_verser: row.a_verser ?? payload.a_verser,
    vol_hint: payload,
  };
}

export async function getRapport(stationCode, date) {
  const local = await db.rapports.where("[station+date]").equals([stationCode, date]).first();
  const sb = getSupabase();
  if (sb) {
    try {
      const { data: st } = await sb.from("stations").select("id").eq("code", stationCode).single();
      if (st) {
        const { data } = await sb.from("rapports_journaliers").select("*, stations(code, nom)").eq("station_id", st.id).eq("date_rapport", date).maybeSingle();
        if (data) {
          const mapped = rowToLocal(data);
          await db.rapports.put(mapped);
          return mapped;
        }
      }
    } catch {
      /* ignore */
    }
  }
  return local || null;
}

export async function indexVeille(stationCode, date, pistoletCode) {
  const prev = await db.rapports.where("station").equals(stationCode).filter((r) => r.date < date).reverse().sortBy("date");
  const last = prev[prev.length - 1];
  const fin = last?.pistolets?.[pistoletCode]?.fin;
  return fin === "" || fin == null ? null : n(fin);
}

async function syncRapportCloud(doc, ref) {
  const sb = getSupabase();
  if (!sb) throw new Error("cloud non configuré");
  const referentiel = ref || (await getLocalRef());
  const station = referentiel.stations.find((s) => s.code === doc.station);
  if (!station) throw new Error("station inconnue : " + doc.station);
  const t = totaux(doc, referentiel);
  const row = {
    id: doc.id,
    station_id: station.id,
    date_rapport: doc.date,
    gerant_id: doc.gerant_id,
    statut: doc.statut,
    ca_lavage: t.ca_lavage,
    tickets: t.tickets,
    depenses: t.depenses,
    remboursement: t.remboursement,
    depots: t.depots,
    commentaire: doc.commentaire || null,
    motif_rejet: doc.motifRejet || null,
    payload: doc,
    client_uuid: doc.client_uuid,
    soumis_le: doc.soumisLe || null,
    valide_par: doc.valide_par || null,
  };
  const { error } = await sb.from("rapports_journaliers").upsert(row, { onConflict: "station_id,date_rapport" });
  if (error) throw new Error(error.message);
  await explodeCloud(sb, doc, referentiel, station.id);
  return { ok: true, t };
}

export async function saveRapport(r, profil, ref, extras = {}) {
  const t = totaux(r, ref);
  const doc = {
    ...r,
    ...extras,
    maj_le: new Date().toISOString(),
    gerant_id: profil?.id || null,
    ...t,
  };
  await db.rapports.put(doc);
  if (doc.statut === "VALIDE") await ecrireMouvementsLocaux(doc, ref);
  const sb = getSupabase();
  if (!sb) {
    return { ok: true, cloud: false, doc };
  }
  try {
    await syncRapportCloud(doc, ref);
    return { ok: true, cloud: true, doc };
  } catch (e) {
    await db.queue.add({ op: "upsert_rapport", payload: doc, created_at: Date.now(), error: String(e.message || e) });
    return { ok: true, cloud: false, pending: true, error: e.message, doc };
  }
}

async function explodeCloud(sb, r, ref, stationId) {
  const { data: header } = await sb.from("rapports_journaliers").select("id, statut").eq("station_id", stationId).eq("date_rapport", r.date).maybeSingle();
  if (!header || header.statut === "VALIDE") return;
  const id = header.id;
  const pist = ref.pistolets.filter((p) => p.station_id === stationId || p.station_code === r.station);
  const pistRows = pist.map((p) => {
    const x = r.pistolets[p.code] || { depart: 0, fin: 0 };
    const fin = x.fin === "" ? n(x.depart) : n(x.fin);
    const prix = p.produit === "GASOIL" ? calculer(r, ref).pGO : calculer(r, ref).pSU;
    return {
      rapport_id: id,
      pistolet_id: p.id,
      index_depart: n(x.depart),
      index_fin: Math.max(fin, n(x.depart)),
      prix_unitaire: prix,
    };
  }).filter((row) => pist.some((p) => p.id === row.pistolet_id));
  if (pistRows.length) await sb.from("rapport_pistolets").upsert(pistRows);

  const lubRows = (ref.lubrifiants || []).map((l) => {
    const x = r.lubrifiants[l.designation] || {};
    return {
      rapport_id: id,
      produit_id: l.id,
      stock_debut: n(x.debut),
      reception: n(x.reception),
      qte_vendue: n(x.vendu),
      prix_unitaire: l.prix_vente,
    };
  });
  if (lubRows.length) await sb.from("rapport_lubrifiants").upsert(lubRows);

  const gazRows = (ref.gaz || []).map((g) => {
    const x = r.gaz[g.designation] || {};
    return {
      rapport_id: id,
      produit_id: g.id,
      stock_present: n(x.present),
      livraison: n(x.livraison),
      qte_vendue: n(x.vendu),
      prix_unitaire: g.prix_vente,
      cout_unitaire: g.cout_achat || 0,
    };
  });
  if (gazRows.length) await sb.from("rapport_gaz").upsert(gazRows);

  const vers = (r.versements || []).map((montant, i) => ({ rapport_id: id, numero: i + 1, montant: n(montant) }));
  if (vers.length) await sb.from("rapport_versements").upsert(vers, { onConflict: "rapport_id,numero" });

  const cats = ref.categories || [];
  await sb.from("lignes_depense").delete().eq("rapport_id", id);
  for (const d of r.depenses || []) {
    const cat = cats.find((c) => c.libelle === d.categorie || c.code === d.categorie);
    if (!cat) continue;
    await sb.from("lignes_depense").insert({ rapport_id: id, categorie_id: cat.id, libelle: d.libelle, montant: n(d.montant) });
  }

  const modes = ["TICKET", "CARTE_STAR", "PLATEFORME_PETROSEN", "ORANGE_MONEY", "WAVE", "TPE", "CREDIT_CLIENT"];
  await sb.from("rapport_reglements").delete().eq("rapport_id", id);
  for (const rg of r.reglements || []) {
    if (!modes.includes(rg.mode) || n(rg.montant) <= 0) continue;
    const client = listeClientsCredit(ref).find((c) => c.code === codeClientCanonique(rg.client));
    await sb.from("rapport_reglements").insert({
      rapport_id: id,
      mode: rg.mode,
      montant: n(rg.montant),
      client_id: rg.mode === "CREDIT_CLIENT" ? (client?.id || rg.client_id || null) : null,
      detail: rg.libelle ? { libelle: rg.libelle } : null,
    });
  }
}

async function ecrireMouvementsLocaux(doc, ref) {
  await db.mouvements.where("rapport_id").equals(doc.id).delete();
  const station = ref.stations.find((s) => s.code === doc.station);
  for (const l of ref.lubrifiants || []) {
    const x = doc.lubrifiants?.[l.designation];
    if (!x) continue;
    if (n(x.vendu)) await db.mouvements.add({ station_id: station.id, produit_id: l.id, date_mvt: doc.date, type: "VENTE", quantite: -n(x.vendu), rapport_id: doc.id });
    if (n(x.reception)) await db.mouvements.add({ station_id: station.id, produit_id: l.id, date_mvt: doc.date, type: "RECEPTION", quantite: n(x.reception), rapport_id: doc.id });
  }
  for (const g of ref.gaz || []) {
    const x = doc.gaz?.[g.designation];
    if (!x) continue;
    if (n(x.vendu)) await db.mouvements.add({ station_id: station.id, produit_id: g.id, date_mvt: doc.date, type: "VENTE", quantite: -n(x.vendu), rapport_id: doc.id });
    if (n(x.livraison)) await db.mouvements.add({ station_id: station.id, produit_id: g.id, date_mvt: doc.date, type: "RECEPTION", quantite: n(x.livraison), rapport_id: doc.id });
  }
}

export async function stocksTheoriques(ref) {
  const referentiel = ref || (await getLocalRef());
  if (!referentiel) return [];
  const stations = referentiel.stations || [];
  const prods = [...(referentiel.lubrifiants || []), ...(referentiel.gaz || [])];
  const mvts = await db.mouvements.toArray();
  const map = {};
  for (const p of [...(ref.lubrifiants || []), ...(ref.gaz || [])]) {
    for (const st of stations) {
      const q = mvts.filter((m) => m.produit_id === p.id && m.station_id === st.id).reduce((s, m) => s + n(m.quantite), 0);
      map[`${st.code}:${p.designation}`] = q;
    }
  }
  const rapports = await db.rapports.toArray();
  for (const r of rapports) {
    if (r.statut !== "VALIDE") {
      for (const l of ref.lubrifiants || []) {
        const x = r.lubrifiants?.[l.designation];
        if (!x) continue;
        const key = `${r.station}:${l.designation}`;
        if (map[key] === 0 || map[key] == null) {
          /* last stock_fin from latest rapport */
        }
      }
    }
  }
  const lastByStation = {};
  for (const r of rapports) {
    if (r.statut !== "VALIDE") continue;
    const prev = lastByStation[r.station];
    if (!prev || (r.date > prev.date)) lastByStation[r.station] = r;
  }
  const rows = [];
  for (const st of ref.stations) {
    const last = lastByStation[st.code];
    for (const l of prods) {
      let stock = map[`${st.code}:${l.designation}`] || 0;
      if (stock === 0 && last) {
        const x = last.lubrifiants?.[l.designation] || last.gaz?.[l.designation];
        if (x) {
          if (x.debut != null) stock = n(x.debut) + n(x.reception) - n(x.vendu);
          if (x.present != null) stock = n(x.present) + n(x.livraison) - n(x.vendu);
        }
      }
      rows.push({ station: st.code, stationNom: st.nom, produit: l.designation, famille: l.famille, stock, seuil: l.seuil_alerte ?? 5, valeur: stock * (l.prix_vente || 0) });
    }
  }
  return rows;
}

async function syncQuartsCloud(withDate) {
  const sb = getSupabase();
  if (!sb) throw new Error("cloud non configuré");
  const pompistes = await db.pompistes.toArray();
  const ref = await getLocalRef();
  let synced = 0;
  let missingRapport = false;
  for (const q of withDate) {
    const pomp = pompistes.find((p) => p.id === q.pompiste_id);
    const st = ref.stations.find((s) => s.id === (pomp?.station_id || q.station_id));
    if (!pomp || !st) continue;
    let rapportId = q.rapport_id || null;
    if (!rapportId) {
      const { data: rapport } = await sb.from("rapports_journaliers").select("id").eq("station_id", st.id).eq("date_rapport", q.date).maybeSingle();
      rapportId = rapport?.id || null;
    }
    if (!rapportId) { missingRapport = true; continue; }
    const { error } = await sb.from("quarts_pompistes").upsert({
      id: q.id,
      rapport_id: rapportId,
      pompiste_id: pomp.id,
      pistolets: q.pistolets || [],
      valeur_ventes: n(q.valeur_ventes),
      prelevement: n(q.prelevement),
      tickets: n(q.tickets),
      cartes_star: n(q.cartes_star),
      petrosen: n(q.petrosen),
      mobile_money: n(q.mobile_money),
      verse: n(q.verse),
    });
    if (error) throw new Error(error.message);
    synced++;
  }
  if (missingRapport) throw new Error("rapport absent pour certains quarts — reprise ultérieure");
  return synced;
}

async function replayMetierQueueItem(sb, item) {
  const parsed = parseQueueMetierOp(item.op);
  if (!parsed) return false;
  const ct = cloudTable(parsed.table);
  if (!ct) throw new Error(`Table cloud inconnue : ${parsed.table}`);
  const dt = dexieTable(parsed.table);
  if (parsed.action === "delete") {
    const id = item.payload?.id;
    if (!id) throw new Error("ID manquant pour suppression");
    const { error } = await sb.from(ct).delete().eq("id", id);
    if (error) throw new Error(error.message);
    await db[dt].delete(id);
    return true;
  }
  const row = item.payload;
  if (parsed.action === "insert") {
    const { error } = await sb.from(ct).insert(row);
    if (error) throw new Error(error.message);
  } else {
    const { error } = await sb.from(ct).upsert(row);
    if (error) throw new Error(error.message);
  }
  await db[dt].put(row);
  return true;
}

export async function flushQueue() {
  const sb = getSupabase();
  if (!sb) return { flushed: 0 };
  const items = await db.queue.toArray();
  let flushed = 0;
  for (const item of items) {
    try {
      if (item.op === "upsert_rapport") {
        const res = await syncRapportCloud(item.payload);
        if (!res.ok) throw new Error(res.error);
      } else if (item.op === "upsert_quarts") {
        await syncQuartsCloud(item.payload);
      } else if (item.op === "upsert_operation_credit") {
        const op = item.payload;
        const { data: cl } = await sb.from("clients_credit").select("id").eq("code", op.client_code).maybeSingle();
        if (!cl) throw new Error("Client crédit introuvable au niveau du cloud");
        const { error } = await sb.from("operations_credit").insert({ ...op, client_id: cl.id });
        if (error) throw new Error(error.message);
      } else if (await replayMetierQueueItem(sb, item)) {
        // upsert_*, insert_*, update_*, delete_* métier / ops terrain
      } else {
        throw new Error(`Opération de file inconnue : ${item.op}`);
      }
      await db.queue.delete(item.id);
      flushed += 1;
    } catch (e) {
      await db.queue.update(item.id, { error: String(e.message || e) });
    }
  }
  if (flushed > 0) await db.meta.put({ key: "last_sync", value: new Date().toISOString() });
  return { flushed };
}

export async function listProfilsCloud() {
  const sb = getSupabase();
  if (!sb) return [];
  const { data } = await sb.from("profils").select("*, stations(code, nom)");
  return data || [];
}

export async function updateProfilRole(id, patch) {
  const sb = getSupabase();
  if (!sb) return { error: "Cloud requis" };
  const { error } = await sb.from("profils").update(patch).eq("id", id);
  return { error: error?.message };
}

export function newId() {
  return uuid();
}

// ── CRUD Stations ──
export async function createStation(station) {
  const sb = getSupabase();
  const row = { id: station.id || uuid(), code: station.code, nom: station.nom, localisation: station.localisation || "", nb_pistolets: n(station.nb_pistolets) || 8, actif: true };
  if (sb) { const { error } = await sb.from("stations").insert(row); if (error) return { error: error.message }; }
  const ref = await getLocalRef(); ref.stations = [...ref.stations, row]; await setLocalRef(ref);
  return { ok: true, station: row };
}
export async function updateStation(id, patch) {
  const sb = getSupabase();
  if (sb) { const { error } = await sb.from("stations").update(patch).eq("id", id); if (error) return { error: error.message }; }
  const ref = await getLocalRef(); ref.stations = ref.stations.map((s) => s.id === id ? { ...s, ...patch } : s); await setLocalRef(ref);
  return { ok: true };
}

// ── CRUD Prix ──
export async function createPrix(prix) {
  const sb = getSupabase();
  const row = { produit: prix.produit, prix_vente: n(prix.prix_vente), prix_achat: prix.prix_achat ? +prix.prix_achat : null, date_effet: prix.date_effet };
  if (sb) { const { error } = await sb.from("prix_carburant").insert(row); if (error) return { error: error.message }; }
  const ref = await getLocalRef(); ref.prix = [...ref.prix, row]; await setLocalRef(ref);
  return { ok: true };
}

// ── CRUD Produits ──
export async function createProduit(produit) {
  const sb = getSupabase();
  const row = { id: produit.id || uuid(), code: produit.code, designation: produit.designation, famille: produit.famille, unite: produit.unite || "unité", prix_vente: n(produit.prix_vente), cout_achat: produit.cout_achat ? n(produit.cout_achat) : null, seuil_alerte: n(produit.seuil_alerte) || 5, ordre: n(produit.ordre) || 99, actif: true };
  if (sb) { const { error } = await sb.from("produits").insert(row); if (error) return { error: error.message }; }
  const ref = await getLocalRef();
  ref.produits = [...(ref.produits || []), row];
  if (row.famille === "LUBRIFIANT" || row.famille === "ACCESSOIRE") ref.lubrifiants = [...(ref.lubrifiants || []), row];
  if (row.famille === "GAZ") ref.gaz = [...(ref.gaz || []), row];
  await setLocalRef(ref);
  return { ok: true, produit: row };
}
export async function updateProduit(id, patch) {
  const sb = getSupabase();
  if (sb) { const { error } = await sb.from("produits").update(patch).eq("id", id); if (error) return { error: error.message }; }
  const ref = await getLocalRef();
  const upd = (arr) => (arr || []).map((p) => p.id === id ? { ...p, ...patch } : p);
  ref.produits = upd(ref.produits); ref.lubrifiants = upd(ref.lubrifiants); ref.gaz = upd(ref.gaz);
  await setLocalRef(ref);
  return { ok: true };
}

// ── CRUD Catégories ──
export async function createCategorie(cat) {
  const sb = getSupabase();
  const natureVal = cat.nature_depense || cat.nature || "FONCTIONNEMENT";
  const row = {
    code: cat.code,
    libelle: cat.libelle,
    nature: natureVal,
    nature_depense: natureVal,
    compte_syscohada: cat.compte_syscohada || "6588",
  };
  if (sb) {
    // Dans Supabase schema.sql, la colonne est 'nature'
    const sbRow = { code: row.code, libelle: row.libelle, nature: row.nature, compte_syscohada: row.compte_syscohada };
    const { error } = await sb.from("categories_depense").insert(sbRow);
    if (error) return { error: error.message };
  }
  const ref = await getLocalRef();
  ref.categories = [...(ref.categories || []), row];
  await setLocalRef(ref);
  return { ok: true, row };
}
export async function updateCategorie(id, patch) {
  const sb = getSupabase();
  const patchClean = { ...patch };
  if (patch.nature_depense && !patch.nature) patchClean.nature = patch.nature_depense;
  if (sb) { const { error } = await sb.from("categories_depense").update(patchClean).eq("id", id); if (error) return { error: error.message }; }
  const ref = await getLocalRef();
  ref.categories = (ref.categories || []).map((c) => (c.id === id || c.code === id) ? { ...c, ...patch, ...patchClean } : c);
  await setLocalRef(ref);
  return { ok: true };
}
export async function deleteCategorie(id) {
  const sb = getSupabase();
  if (sb) { const { error } = await sb.from("categories_depense").delete().eq("id", id); if (error) return { error: error.message }; }
  const ref = await getLocalRef();
  ref.categories = (ref.categories || []).filter((c) => c.id !== id && c.code !== id);
  await setLocalRef(ref);
  return { ok: true };
}

// ── CRUD Clients crédit ──
export async function createClientCredit(client) {
  const sb = getSupabase();
  const code = codeClientCanonique(client.code);
  const row = { id: client.id || uuid(), code, nom: client.nom, plafond: n(client.plafond) || 0, actif: true };
  if (sb) { const { error } = await sb.from("clients_credit").insert(row); if (error) return { error: error.message }; }
  const ref = await getLocalRef();
  const pro = { code, nom_entreprise: client.nom, plafond_credit: row.plafond, actif: true, station_id: client.station_id || null };
  ref.clients_pro = [...(ref.clients_pro || []), pro];
  ref.clients = listeClientsCredit(ref);
  await setLocalRef(ref);
  return { ok: true, client: row };
}
export async function updateClientCredit(id, patch) {
  const sb = getSupabase();
  const canonPatch = patch.code ? { ...patch, code: codeClientCanonique(patch.code) } : patch;
  if (sb) { const { error } = await sb.from("clients_credit").update(canonPatch).eq("id", id); if (error) return { error: error.message }; }
  const ref = await getLocalRef();
  ref.clients = (ref.clients || []).map((c) => (c.id === id || c.code === id) ? { ...c, ...canonPatch } : c);
  ref.clients_pro = (ref.clients_pro || []).map((c) => (c.id === id || c.code === id) ? {
    ...c,
    ...canonPatch,
    nom_entreprise: canonPatch.nom ?? c.nom_entreprise,
    plafond_credit: canonPatch.plafond ?? c.plafond_credit,
  } : c);
  ref.clients = listeClientsCredit(ref);
  await setLocalRef(ref);
  return { ok: true };
}

// ── CRUD Prix (suppression d'une saisie erronée) ──
export async function deletePrix(id) {
  const sb = getSupabase();
  if (sb) { const { error } = await sb.from("prix_carburant").delete().eq("id", id); if (error) return { error: error.message }; }
  const ref = await getLocalRef();
  ref.prix = (ref.prix || []).filter((p) => p.id !== id);
  await setLocalRef(ref);
  return { ok: true };
}

// ── Livraisons carburant ──
export async function saveLivraison(liv) {
  const row = { id: liv.id || uuid(), station_id: liv.station_id, date_livraison: liv.date_livraison, numero_bl: liv.numero_bl, produit: liv.produit, volume_l: n(liv.volume_l), depot: liv.depot || "", camion: liv.camion || "", chauffeur: liv.chauffeur || "", prix_achat: liv.prix_achat ? +liv.prix_achat : null, manquant_l: n(liv.manquant_l) };
  const sb = getSupabase();
  if (sb) { const { error } = await sb.from("livraisons_carburant").upsert(row); if (error) return { error: error.message }; }
  await db.livraisons.put(row);
  return { ok: true };
}
export async function listLivraisons(stationId) {
  const sb = getSupabase();
  if (sb) { try { const { data } = await sb.from("livraisons_carburant").select("*").eq("station_id", stationId).order("date_livraison", { ascending: false }).limit(100); if (data) return data; } catch {} }
  return db.livraisons.where("station_id").equals(stationId).reverse().sortBy("date_livraison");
}

// ── Jauges cuves ──
function jaugeVersVuePistolets(j) {
  const date_jauge = j.date_jauge || j.date;
  const jauge_j = j.jauge_j != null && j.jauge_j !== "" ? n(j.jauge_j) : n(j.stock_theorique);
  const hasJ1 = j.jauge_j1 != null && j.jauge_j1 !== "";
  const jauge_j1 = hasJ1 ? n(j.jauge_j1) : (j.volume_physique != null ? n(j.volume_physique) : null);
  return {
    ...j,
    date_jauge,
    produit: j.produit,
    jauge_j,
    livraison_l: n(j.livraison_l),
    vente_j: n(j.vente_j),
    jauge_j1,
  };
}

export async function saveJauge(jauge) {
  const theo = n(jauge.jauge_j) + n(jauge.livraison_l) - n(jauge.vente_j);
  const hasJ1 = jauge.jauge_j1 != null && jauge.jauge_j1 !== "";
  const physique = hasJ1 ? n(jauge.jauge_j1) : n(jauge.jauge_j);
  return saveJaugeCuve({
    station_id: jauge.station_id,
    date: jauge.date_jauge,
    date_jauge: jauge.date_jauge,
    produit: jauge.produit,
    volume_physique: physique,
    stock_theorique: theo,
    ecart_litres: hasJ1 ? n(jauge.jauge_j1) - theo : 0,
    hauteur_cm: n(jauge.hauteur_cm),
    jauge_j: n(jauge.jauge_j),
    livraison_l: n(jauge.livraison_l),
    vente_j: n(jauge.vente_j),
    jauge_j1: hasJ1 ? n(jauge.jauge_j1) : null,
    operateur: jauge.operateur || "",
  });
}
export async function listJauges(stationId) {
  const ops = await listJaugesCuves(stationId);
  let legacy = [];
  try {
    if (db.jauges) {
      legacy = await db.jauges.where("station_id").equals(stationId).reverse().sortBy("date_jauge");
    }
  } catch { /* table absente en test */ }
  const seen = new Set();
  const out = [];
  for (const j of [...ops, ...legacy].map(jaugeVersVuePistolets)) {
    const k = `${j.date_jauge}|${j.produit}|${j.id || ""}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(j);
  }
  return out.sort((a, b) => (b.date_jauge || "").localeCompare(a.date_jauge || ""));
}

// ── Pompistes ──
export async function listPompistes(stationId) {
  const sb = getSupabase();
  if (sb) {
    try {
      const { data } = await sb.from("pompistes").select("*").eq("station_id", stationId);
      if (data) return data;
    } catch {}
  }
  return db.pompistes.where("station_id").equals(stationId).toArray();
}
export async function savePompiste(p) {
  const row = { id: p.id || uuid(), station_id: p.station_id, nom: p.nom, actif: p.actif !== false };
  const sb = getSupabase();
  if (sb) { const { error } = await sb.from("pompistes").upsert(row); if (error) return { error: error.message }; }
  await db.pompistes.put(row);
  return { ok: true, pompiste: row };
}

// ══════════════════════════════════════════════════════════════════════════
export async function listQuarts(dateISO) {
  const key = dateISO || todayISO();
  const sb = getSupabase();
  if (sb) {
    try {
      const { data: rapports } = await sb.from("rapports_journaliers").select("id").eq("date_rapport", key);
      const ids = (rapports || []).map((r) => r.id);
      if (ids.length > 0) {
        const { data } = await sb.from("quarts_pompistes").select("*").in("rapport_id", ids).limit(200);
        if (data) {
          const merged = data.map((q) => ({ ...q, date: key }));
          for (const m of merged) await db.quarts.put(m);
          return merged;
        }
      }
    } catch {}
  }
  return db.quarts.where("date").equals(key).toArray();
}

export async function saveQuarts(quarts) {
  const withDate = quarts.map((q) => ({ ...q, date: q.date || todayISO() }));
  for (const q of withDate) await db.quarts.put(q);
  const sb = getSupabase();
  if (!sb) return { ok: true, cloud: false, count: withDate.length };
  try {
    await syncQuartsCloud(withDate);
    return { ok: true, cloud: true, count: withDate.length };
  } catch (e) {
    await db.queue.add({ op: "upsert_quarts", payload: withDate, created_at: Date.now(), error: String(e.message || e) });
    return { ok: true, cloud: false, pending: true, count: withDate.length, error: e.message };
  }
}

// ── Cuves ──
export async function listCuves(stationId) {
  const ref = await getLocalRef();
  const isUUID = (str) => typeof str === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);

  let targetStationId = stationId;
  if (stationId && !isUUID(stationId)) {
    const match = (ref.stations || []).find((s) => rowMatchesStation(s, stationId, ref.stations));
    if (match && isUUID(match.id)) {
      targetStationId = match.id;
    }
  }

  const sb = getSupabase();
  if (sb && targetStationId && isUUID(targetStationId)) {
    try {
      const { data } = await sb.from("cuves").select("*").eq("station_id", targetStationId);
      if (data?.length) {
        ref.cuves = [...(ref.cuves || []).filter((c) => !data.some((d) => d.id === c.id)), ...data];
        await setLocalRef(ref);
        return data;
      }
    } catch {}
  }
  return (ref.cuves || []).filter((c) => rowMatchesStation(c, stationId, ref.stations));
}

export async function saveCuve(cuve) {
  const ref = await getLocalRef();
  const isUUID = (str) => typeof str === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);

  // 1. Résolution de l'identifiant station (UUID valide pour Supabase ou fallback)
  let resolvedStationId = cuve.station_id;
  if (!isUUID(resolvedStationId)) {
    const match = (ref.stations || []).find((s) => rowMatchesStation(s, resolvedStationId, ref.stations));
    if (match && isUUID(match.id)) {
      resolvedStationId = match.id;
    } else {
      const firstWithUuid = (ref.stations || []).find((s) => isUUID(s.id));
      if (firstWithUuid) resolvedStationId = firstWithUuid.id;
    }
  }

  const finalStationId = isUUID(resolvedStationId) ? resolvedStationId : (cuve.station_id || "st-hann");
  const cuveId = isUUID(cuve.id) ? cuve.id : uuid();

  const row = {
    id: cuveId,
    station_id: finalStationId,
    nom: cuve.nom || cuve.code || `Cuve ${cuve.produit}`,
    code: cuve.code || cuveId.slice(0, 8),
    produit: cuve.produit,
    capacite_l: n(cuve.capacite_l) || null,
    actif: cuve.actif !== false,
  };

  const sb = getSupabase();
  if (sb && isUUID(finalStationId)) {
    try {
      const { error } = await sb.from("cuves").upsert(row);
      if (error) {
        console.warn("Avertissement synchronisation cuve Supabase:", error.message);
      }
    } catch (e) {
      console.warn("Exception synchronisation cuve Supabase:", e);
    }
  }

  // Persistance systématique dans le référentiel local / Dexie (Offline-First)
  ref.cuves = [
    ...(ref.cuves || []).filter((c) => c.id !== row.id && c.id !== cuve.id),
    row,
  ];
  await setLocalRef(ref);
  return { ok: true, cuve: row };
}

export async function deleteCuve(id) {
  const isUUID = (str) => typeof str === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);
  const sb = getSupabase();
  if (sb && isUUID(id)) {
    try {
      await sb.from("cuves").delete().eq("id", id);
    } catch {}
  }
  const ref = await getLocalRef();
  ref.cuves = (ref.cuves || []).filter((c) => c.id !== id);
  await setLocalRef(ref);
  return { ok: true };
}

// ── Opérations crédit ──
export async function saveOperationCredit(op) {
  const row = { client_code: codeClientCanonique(op.client_code), station_id: op.station_id, date_op: op.date_op, matricule: op.matricule || "", volume_l: n(op.volume_l), valeur_cons: n(op.valeur_cons), depot: n(op.depot), rapport_id: op.rapport_id || null };
  const id = await db.operations_credit.add(row);
  const sb = getSupabase();
  if (sb) {
    try {
      const { data: cl } = await sb.from("clients_credit").select("id").eq("code", op.client_code).maybeSingle();
      if (!cl) throw new Error("Client crédit introuvable au niveau du cloud");
      const { error } = await sb.from("operations_credit").insert({ ...row, client_id: cl.id });
      if (error) throw new Error(error.message);
    } catch (e) {
      await db.queue.add({ op: "upsert_operation_credit", payload: row, created_at: Date.now(), error: String(e.message || e) });
      return { ok: true, cloud: false, pending: true, id, row, error: e.message };
    }
  }
  return { ok: true, cloud: Boolean(sb), id, row };
}
export async function listOperationsCredit(clientCode) {
  const codes = codesClientEquivalents(clientCode);
  const sb = getSupabase();
  if (sb) {
    try {
      const { data: cls } = await sb.from("clients_credit").select("id").in("code", codes);
      const ids = (cls || []).map((c) => c.id);
      if (ids.length) {
        const { data } = await sb.from("operations_credit").select("*").in("client_id", ids).order("date_op", { ascending: false }).limit(200);
        if (data) return data;
      }
    } catch {}
  }
  const lots = await Promise.all(
    codes.map((c) => db.operations_credit.where("client_code").equals(c).reverse().sortBy("date_op"))
  );
  return lots.flat().sort((a, b) => (b.date_op || "").localeCompare(a.date_op || ""));
}
export async function soldeClient(clientCode) {
  const ops = await listOperationsCredit(clientCode);
  return ops.reduce((s, o) => s + n(o.depot) - n(o.valeur_cons), 0);
}

export async function listNotifications() {
  const sb = getSupabase();
  if (!sb) return [];
  try {
    const { data, error } = await sb.from("notifications").select("*").order("cree_le", { ascending: false }).limit(30);
    if (error || !data) return [];
    return data;
  } catch {
    return [];
  }
}

export async function marquerNotificationLue(id) {
  const sb = getSupabase();
  if (!sb) return { ok: false };
  const { error } = await sb.from("notifications").update({ lu: true }).eq("id", id);
  return error ? { error: error.message } : { ok: true };
}

// ── Suppression d'un rapport (brouillons / rejetés) ──
export async function deleteRapport(doc, ref) {
  if (!doc || !doc.id) return { error: "Rapport invalide" };
  if (doc.statut === "VALIDE") return { error: "Un rapport validé ne peut pas être supprimé — historique gardé" };
  const sb = getSupabase();
  if (sb) {
    try {
      const referentiel = ref || (await getLocalRef());
      const station = referentiel.stations.find((s) => s.code === doc.station);
      if (station) {
        const { error } = await sb.from("rapports_journaliers").delete().eq("station_id", station.id).eq("date_rapport", doc.date);
        if (error && !String(error.message || "").toLowerCase().includes("no rows")) {
          if (String(error.message || "").toLowerCase().includes("policy")) return { error: "Suppression refusée côté serveur (RLS)" };
        }
      }
    } catch (e) {
      return { error: String(e.message || e) };
    }
  }
  await db.rapports.delete(doc.id);
  await db.mouvements.where("rapport_id").equals(doc.id).delete();
  await db.quarts.where("rapport_id").equals(doc.id).delete();
  const queued = await db.queue.toArray();
  for (const q of queued) {
    if (q.op === "upsert_rapport" && q.payload?.id === doc.id) await db.queue.delete(q.id);
  }
  return { ok: true };
}

// ── Paramètres réseau ──
export const PARAMETRES_DEFAUT = { id: "reseau", nom_reseau: "STAR ENERGY", devise: "FCFA", adresse: "", contact: "" };

export async function getParametres() {
  const sb = getSupabase();
  if (sb) {
    try {
      const { data } = await sb.from("parametres_networks").select("*").eq("id", "reseau").maybeSingle();
      if (data) return { ...PARAMETRES_DEFAUT, ...data };
    } catch {
      /* hors ligne : cache locale */
    }
  }
  const local = await db.meta.get("parametres");
  return { ...PARAMETRES_DEFAUT, ...(local?.value || {}) };
}

export async function saveParametres(p) {
  const row = { ...PARAMETRES_DEFAUT, ...p, id: "reseau", maj_le: new Date().toISOString() };
  await db.meta.put({ key: "parametres", value: row });
  const sb = getSupabase();
  if (!sb) return { ok: true, cloud: false, parametres: row };
  try {
    const { error } = await sb.from("parametres_networks").upsert(row);
    if (error) throw new Error(error.message);
    return { ok: true, cloud: true, parametres: row };
  } catch (e) {
    return { ok: true, cloud: false, pending: true, parametres: row, error: e.message };
  }
}

// ── Diagnostic synchronisation ──
export async function diagSync() {
  const sb = getSupabase();
  const pending = await db.queue.count();
  const localRapports = await db.rapports.count();
  const lastSyncMeta = await db.meta.get("last_sync");
  const result = { cloud: !!sb, enLigne: !!navigator?.onLine, pending, localRapports, lastSync: lastSyncMeta?.value || null, ok: false };
  if (sb) {
    try {
      const { count, error } = await sb.from("rapports_journaliers").select("id", { count: "exact", head: true });
      if (error) { result.erreur = error.message; } else { result.ok = true; result.cloudRapports = count ?? 0; }
    } catch (e) { result.erreur = String(e.message || e); }
  } else {
    result.erreur = "Cloud non configuré — mode démonstration locale";
  }
  return result;
}

// ══════════════════════════════════════════════════════════════════════════
// VAGUE 2 — CRUD générique §33/§34/§38 (offline-first : Supabase → Dexie + audit)
// Convention identique à saveLivraison/createClientCredit : la grille par défaut
// (§6 RBAC) est testée côté page ; ici uniquement persistance + audit local.
// ══════════════════════════════════════════════════════════════════════════

const TABLES_METIER = {
  clients_pro: { libelle: "clients_professionnels", champCle: "code", cloud: "clients_professionnels" },
  vehicules: { libelle: "vehicules", champCle: "immatriculation", cloud: "vehicules" },
  fournisseurs: { libelle: "fournisseurs", champCle: "code", cloud: "fournisseurs" },
  achats: { libelle: "achats", champCle: "id", cloud: "achats_carburant" },
  depenses: { libelle: "depenses", champCle: "id", cloud: "depenses" },
  equipements: { libelle: "equipements", champCle: "id", cloud: "equipements" },
  maintenances: { libelle: "maintenances", champCle: "id", cloud: "maintenances" },
  incidents: { libelle: "incidents", champCle: "id", cloud: "incidents" },
};

export function listTablesMetier() {
  return Object.keys(TABLES_METIER);
}

// ── Formulaire générique (table → colonnes éditables sous forme de liste) ──
export function colonnesMetier(table) {
  if (table === "clients_pro") {
    return [
      { cle: "code", libelle: "Code client", requis: true },
      { cle: "nom_entreprise", libelle: "Entreprise", requis: true },
      { cle: "contact", libelle: "Contact", requis: false },
      { cle: "telephone", libelle: "Téléphone", requis: false },
      { cle: "email", libelle: "Email", requis: false },
      { cle: "plafond_credit", libelle: "Plafond crédit (F)", requis: false },
    ];
  }
  if (table === "vehicules") {
    return [
      { cle: "immatriculation", libelle: "Immatriculation", requis: true },
      { cle: "marque", libelle: "Marque", requis: false },
      { cle: "modele", libelle: "Modèle", requis: false },
      { cle: "carburant", libelle: "Carburant", requis: false },
    ];
  }
  if (table === "fournisseurs") {
    return [
      { cle: "code", libelle: "Code fournisseur", requis: true },
      { cle: "nom_fournisseur", libelle: "Nom", requis: true },
      { cle: "telephone", libelle: "Téléphone", requis: false },
      { cle: "email", libelle: "Email", requis: false },
    ];
  }
  if (table === "achats") {
    return [
      { cle: "date_achat", libelle: "Date", requis: true },
      { cle: "designation", libelle: "Désignation", requis: true },
      { cle: "quantite_achat", libelle: "Quantité", requis: false },
      { cle: "montant_total", libelle: "Montant total (F)", requis: false },
      { cle: "statut_achat", libelle: "Statut", requis: false },
    ];
  }
  if (table === "depenses") {
    return [
      { cle: "date_depense", libelle: "Date", requis: true },
      { cle: "categorie_depense", libelle: "Catégorie", requis: false },
      { cle: "designation_depense", libelle: "Désignation", requis: false },
      { cle: "montant_depense", libelle: "Montant (F)", requis: true },
      { cle: "mode_paiement", libelle: "Mode paiement", requis: false },
    ];
  }
  if (table === "equipements") {
    return [
      { cle: "type_equipement", libelle: "Type", requis: true },
      { cle: "designation_equipement", libelle: "Désignation", requis: false },
      { cle: "date_installation", libelle: "Installation", requis: false },
      { cle: "etat_equipement", libelle: "État", requis: false },
    ];
  }
  if (table === "maintenances") {
    return [
      { cle: "type_maintenance", libelle: "Type", requis: true },
      { cle: "equipement_id", libelle: "Équipement", requis: true },
      { cle: "date_maintenance", libelle: "Date", requis: false },
      { cle: "cout_maintenance", libelle: "Coût (F)", requis: false },
      { cle: "statut_maintenance", libelle: "Statut", requis: false },
    ];
  }
  if (table === "incidents") {
    return [
      { cle: "motif_incident", libelle: "Motif", requis: true },
      { cle: "incident_date", libelle: "Date", requis: true },
      { cle: "description_incident", libelle: "Description", requis: false },
      { cle: "priorite_incident", libelle: "Priorité", requis: false },
    ];
  }
  return [];
}

// ── §33 : helpers métier génériques (collecte Supabase + Dexie, save, delete) ──
// Tous les CRUD spécifiques (fournisseurs, achats, depenses, equipements,
// maintenances, incidents, clients_pro, vehicules) sont construits sur ces
// trois fonctions + TABLES_META_METIER / TABLES_CLOUD_METIER ci-dessous.

export function champCle(table) {
  return TABLES_METIER[table]?.champCle || TABLES_META_METIER[table]?.champCle || "id";
}

async function lastMetier(table) {
  const dt = dexieTable(table);
  try {
    if (db[dt]?.orderBy) {
      const rows = await db[dt].orderBy("created_at").reverse().limit(1).toArray();
      if (rows.length) return rows;
    }
  } catch {}
  try {
    const all = await db[dt].toArray();
    return all.length ? [all[all.length - 1]] : [];
  } catch {
    return [];
  }
}

async function collectMetier(table, stationId) {
  const sb = getSupabase();
  const ct = cloudTable(table) || TABLES_METIER[table]?.cloud;
  const dt = dexieTable(table);
  const seen = new Set();
  const rows = [];
  if (sb && ct) {
    try {
      const { data } = await sb.from(ct).select("*").order("created_at", { ascending: false }).limit(500);
      for (const r of data || []) {
        const key = r.id || r.code;
        if (key && !seen.has(key)) { seen.add(key); rows.push(r); }
      }
    } catch {}
  }
  let local = [];
  try { local = await db[dt].orderBy("created_at").reverse().toArray(); } catch { try { local = await db[dt].toArray(); } catch {} }
  for (const r of local) {
    const key = r.id || r.code;
    if (key && !seen.has(key)) { seen.add(key); rows.push(r); }
  }
  if (stationId) {
    const stations = await stationsDuReferentiel();
    return rows.filter((r) => rowMatchesStation(r, stationId, stations));
  }
  return rows;
}

export async function createMetier(table, data) {
  const dt = dexieTable(table);
  const ct = cloudTable(table) || TABLES_METIER[table]?.cloud;
  const row = { ...data };
  if (!row.id) row.id = uuid();
  if (!row.created_at) row.created_at = new Date().toISOString();
  const sb = getSupabase();
  if (sb && ct) {
    try {
      const { error } = await sb.from(ct).insert(row);
      if (error) throw new Error(error.message);
    } catch (e) {
      await db.queue.add({ op: `insert_${table}`, payload: row, created_at: Date.now(), error: String(e.message || e) });
      await db[dt].put(row);
      return { ok: true, cloud: false, pending: true, error: e.message, row };
    }
  }
  await db[dt].put(row);
  await db.audit_logs.put({ id: uuid(), table: table, action: "CREATE", objet_id: row.id || null, ancienne_valeur: null, nouvelle_valeur: row, created_at: new Date().toISOString() });
  return { ok: true, row };
}

export async function updateMetier(table, id, patch) {
  const dt = dexieTable(table);
  const ct = cloudTable(table) || TABLES_METIER[table]?.cloud;
  const existing = await db[dt].get(id);
  const prev = existing || (await lastMetier(table))[0] || null;
  const row = { ...(existing || {}), ...patch, id, maj_le: new Date().toISOString() };
  const sb = getSupabase();
  if (sb && ct) {
    try {
      const { error } = await sb.from(ct).update(patch).eq("id", id);
      if (error) throw new Error(error.message);
    } catch (e) {
      await db.queue.add({ op: `update_${table}`, payload: row, created_at: Date.now(), error: String(e.message || e) });
      await db[dt].put(row);
      return { ok: true, cloud: false, pending: true, error: e.message, row };
    }
  }
  await db[dt].put(row);
  await db.audit_logs.put({ id: uuid(), table: table, action: "UPDATE", objet_id: id, ancienne_valeur: prev || {}, nouvelle_valeur: row, created_at: new Date().toISOString() });
  return { ok: true, row };
}

export async function deleteMetier(table, id) {
  const dt = dexieTable(table);
  const ct = cloudTable(table) || TABLES_METIER[table]?.cloud;
  const existing = await db[dt].get(id);
  const prev = existing || null;
  const sb = getSupabase();
  if (sb && ct) {
    try {
      const { error } = await sb.from(ct).delete().eq("id", id);
      if (error) throw new Error(error.message);
    } catch (e) {
      await db.queue.add({ op: `delete_${table}`, payload: { id }, created_at: Date.now(), error: String(e.message || e) });
      await db[dt].delete(id);
      return { ok: true, cloud: false, pending: true, error: e.message };
    }
  }
  await db[dt].delete(id);
  await db.audit_logs.put({ id: uuid(), table: table, action: "DELETE", objet_id: id, ancienne_valeur: prev || {}, nouvelle_valeur: null, created_at: new Date().toISOString() });
  return { ok: true };
}

// ╔═════════════════════════════════════════════════════════════════════════
// ║ VAGUE 2 — CRUD métier §33/§34/§38 (parametrage réseau, offline-first)
// ╚═════════════════════════════════════════════════════════════════════════
// Convention : Dexie = source de vérité locale (PWA hors-ligne) ;
// Supabase = upsert best-effort quand cloud configuré, sinon file d'attente.
// @param {string} table  — nom Dexie (§33 : clients_pro/vehicules/fournisseurs/…)
// @param {object} payload
function newIdMeta(table) {
  return {
    clients_pro: () => uuid(),
    vehicules: () => uuid(),
    fournisseurs: () => uuid(),
    achats: () => uuid(),
    depenses: () => uuid(),
    equipements: () => uuid(),
    maintenances: () => uuid(),
    incidents: () => uuid(),
    sessions_caisse: () => uuid(),
  }[table]?.() || uuid();
}
export async function listMetier(table, stationId, champFiltre) {
  const champ = champFiltre || TABLES_META_METIER[table]?.station;
  const ct = cloudTable(table);
  const dt = dexieTable(table);
  const sb = getSupabase();
  if (sb && ct && champ) {
    try {
      const { data } = await sb.from(ct).select("*").eq(champ, stationId).order("created_at", { ascending: false }).limit(500);
      if (data?.length) {
        for (const r of data) { try { await db[dt].put(r); } catch {} }
        return data;
      }
    } catch {}
  }
  if (!champ) return db[dt].toArray();
  return db[dt].where(champ).equals(stationId).reverse().sortBy("created_at");
}

export async function saveMetierRow(table, row) {
  const meta = TABLES_META_METIER[table] || {};
  const dt = dexieTable(table);
  const ct = cloudTable(table);
  const r = { ...row, id: row.id || newIdMeta(table) };
  if (!r.created_at) r.created_at = new Date().toISOString();
  r.maj_le = new Date().toISOString();
  const sb = getSupabase();
  if (sb && ct) {
    try {
      const { error } = await sb.from(ct).upsert(r);
      if (error) throw new Error(error.message);
    } catch (e) {
      await db.queue.add({ op: `upsert_${table}`, payload: r, created_at: Date.now(), error: String(e.message || e) });
      await db[dt].put(r);
      return { ok: true, pending: true, row: r };
    }
  }
  await db[dt].put(r);
  await db.audit_logs.put({ id: uuid(), table, action: "SAVE", objet_id: r[meta.champCle] || r.id, nouvelle_valeur: r, created_at: new Date().toISOString() });
  return { ok: true, row: r };
}

export async function deleteMetierRow(table, id) {
  const dt = dexieTable(table);
  const ct = cloudTable(table);
  const sb = getSupabase();
  if (sb && ct) {
    try {
      const { error } = await sb.from(ct).delete().eq("id", id);
      if (error) throw new Error(error.message);
    } catch (e) {
      await db.queue.add({ op: `delete_${table}`, payload: { id }, created_at: Date.now(), error: String(e.message || e) });
    }
  }
  await db[dt].delete(id);
  await db.audit_logs.put({ id: uuid(), table, action: "DELETE", objet_id: id, ancienne_valeur: { id }, created_at: new Date().toISOString() });
  return { ok: true };
}

/** Persistance offline-first pour opérations terrain Vague 2 */
async function saveOpRow(table, row) {
  const dt = dexieTable(table);
  const ct = cloudTable(table);
  const r = {
    ...row,
    id: row.id || uuid(),
    created_at: row.created_at || new Date().toISOString(),
    maj_le: new Date().toISOString(),
  };
  await db[dt].put(r);
  const sb = getSupabase();
  if (sb && ct) {
    try {
      let cloudRow = r;
      if (TABLES_OPS_CLOUD[table]) {
        cloudRow = {
          id: r.id,
          station_id: r.station_id,
          date: r.date,
          statut: r.statut || "EN_COURS",
          pompiste_id: r.pompiste_id || null,
          payload: r,
          created_at: r.created_at,
          maj_le: r.maj_le,
        };
      }
      const { error } = await sb.from(ct).upsert(cloudRow);
      if (error) throw new Error(error.message);
    } catch (e) {
      await db.queue.add({ op: `upsert_${table}`, payload: r, created_at: Date.now(), error: String(e.message || e) });
      return { ok: true, pending: true, row: r };
    }
  }
  return { ok: true, row: r };
}

// ── CRUD clients_pro (clients professionnels) ──
export async function createClientPro(c) {
  const res = await saveMetierRow("clients_pro", { ...c, code: c.code || uuid() });
  return { ...res, client: res.row };
}
export async function updateClientPro(id, patch) {
  const gun = await saveMetierRow("clients_pro", { ...patch, id });
  return gun;
}
export async function deleteClientPro(id) { return deleteMetierRow("clients_pro", id); }
export async function listClientsPro(stationId) { return listMetier("clients_pro", stationId); }
export async function createVehicule(v) { return saveMetierRow("vehicules", v); }
export async function updateVehicule(id, patch) { return saveMetierRow("vehicules", { ...patch, id }); }
export async function deleteVehicule(id) { return deleteMetierRow("vehicules", id); }
export async function listVehicules(stationId, clientCode) {
  return (await listMetier("vehicules", stationId)).filter((v) => !clientCode || v.client_code === clientCode);
}

// ── Gestion de l'accès sécurisé Espace Client Pro ──
export async function creerAccesClientPro(args = {}) {
  await ensureLocalSeed();
  const cl = args.client || {};
  const cleanEmail = (args.email || cl.email || "").trim().toLowerCase();
  const clientCode = args.clientCode || cl.code || "";
  const clientId = args.clientId || cl.id || cl.code || clientCode || null;
  const nomEntreprise = args.nomEntreprise || cl.nom_entreprise || cl.nom || clientCode;
  const telephone = args.telephone || cl.telephone || "";
  const stationId = args.stationId || args.station_id || cl.station_id || "";
  const rawPassword = (args.password || "Client2026!").trim();

  if (!cleanEmail) return { ok: false, error: "L'adresse email est requise pour créer l'accès client." };
  
  let userId = `u-client-${Date.now().toString(36)}`;

  // Création dans Supabase Auth si en ligne
  if (isCloudConfigured()) {
    try {
      const anonClient = createClient(
        import.meta.env.VITE_SUPABASE_URL,
        import.meta.env.VITE_SUPABASE_ANON_KEY,
        { auth: { persistSession: false, autoRefreshToken: false } }
      );
      const { data: authData, error: authErr } = await anonClient.auth.signUp({
        email: cleanEmail,
        password: rawPassword,
        options: {
          data: {
            nom_complet: nomEntreprise || clientCode,
            role: "client_pro",
            client_code: clientCode,
            station_id: stationId || null,
            telephone: telephone ? telephone.trim() : "",
          },
        },
      });
      if (authErr && !authErr.message?.toLowerCase().includes("already registered")) {
        console.warn("Notice Supabase Auth client_pro:", authErr.message);
      } else if (authData?.user?.id) {
        userId = authData.user.id;
      }
    } catch (e) {
      console.warn("Exception auth client_pro:", e);
    }
  }

  // Enregistrement dans Dexie db.users
  const newUser = {
    id: userId,
    email: cleanEmail,
    password: rawPassword,
    nom_complet: nomEntreprise || clientCode,
    role: "client_pro",
    client_code: clientCode,
    station_id: stationId || null,
    telephone: telephone ? telephone.trim() : "",
    actif: true,
    created_at: new Date().toISOString(),
  };
  await db.users.put(newUser);

  // Mise à jour de la fiche client
  if (clientId) {
    await updateClientPro(clientId, {
      user_id: userId,
      email: cleanEmail,
      acces_actif: true,
      dernier_acces_cree_le: new Date().toISOString(),
    });
  }

  return { ok: true, userId, email: cleanEmail, password: rawPassword };
}

export async function toggleAccesClientPro(clientId, actif) {
  await ensureLocalSeed();
  const cl = await db.clients_pro.get(clientId);
  if (!cl) return { ok: false, error: "Client introuvable." };
  const updated = await updateClientPro(clientId, { acces_actif: !!actif });
  if (cl.user_id) {
    const user = await db.users.get(cl.user_id);
    if (user) {
      await db.users.put({ ...user, actif: !!actif });
    }
  }
  return { ok: true, client: updated };
}

// ── CRUD Programmes de Bons de Carburant & Flotte ──

export async function listProgrammesBons(stationOrOpts, maybeClientCode = null) {
  await ensureLocalSeed();
  let targetStation = null;
  let targetClient = null;

  if (stationOrOpts && typeof stationOrOpts === "object" && !Array.isArray(stationOrOpts)) {
    targetStation = stationOrOpts.station_id || stationOrOpts.stationId || stationOrOpts.station || null;
    targetClient = stationOrOpts.client_code || stationOrOpts.clientCode || stationOrOpts.client || null;
  } else {
    targetStation = stationOrOpts || null;
    targetClient = maybeClientCode || null;
  }

  const isUUID = (str) => typeof str === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);

  let rows = [];
  const sb = getSupabase();
  if (sb) {
    try {
      let query = sb.from("programmes_bons").select("*").order("created_at", { ascending: false });
      if (targetStation) {
        let stUuid = isUUID(targetStation) ? targetStation : null;
        if (!stUuid) {
          const ref = await getLocalRef();
          const match = (ref.stations || []).find((s) => rowMatchesStation(s, targetStation, ref.stations));
          if (match && isUUID(match.id)) stUuid = match.id;
        }
        if (stUuid) {
          query = query.eq("station_id", stUuid);
        }
      }
      if (targetClient) {
        query = query.eq("client_code", targetClient);
      }
      const { data, error } = await query;
      if (!error && Array.isArray(data)) {
        for (const r of data) {
          const payload = r.payload || {};
          const merged = { ...payload, ...r, id: r.id };
          await db.programmes_bons.put(merged);
        }
      }
    } catch (e) {
      console.warn("Notice: sync programmes_bons", e);
    }
  }

  rows = await db.programmes_bons.toArray();
  const stations = await stationsDuReferentiel();
  if (targetStation) {
    rows = rows.filter((p) => rowMatchesStation(p, targetStation, stations));
  }
  if (targetClient) {
    rows = rows.filter((p) => p.client_code === targetClient);
  }

  return rows
    .map((p) => ({
      ...p,
      synthese: calculerSyntheseProgramme(p),
    }))
    .sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
}

export async function getProgrammeBons(id) {
  await ensureLocalSeed();
  const p = await db.programmes_bons.get(id);
  if (!p) return null;
  return {
    ...p,
    synthese: calculerSyntheseProgramme(p),
  };
}

export async function createProgrammeBons(prog, auteurInfo = null) {
  await ensureLocalSeed();
  const id = prog.id || uuid();
  const numero_programme = prog.numero_programme || genererNumeroProgramme(prog.date_demande || prog.date_debut);
  const volDemand = n(prog.volume_demande ?? prog.volume_demande_l ?? prog.volume_total_demande ?? 0);
  const volAuto = prog.volume_autorise != null ? n(prog.volume_autorise) : prog.volume_autorise_l != null ? n(prog.volume_autorise_l) : prog.volume_total_accorde != null ? n(prog.volume_total_accorde) : volDemand;
  const volConso = n(prog.volume_consomme ?? prog.volume_consomme_l ?? 0);
  const volRestant = Math.max(0, volAuto - volConso);
  const stationId = prog.station_id || prog.stationId || prog.station || "st-hann";

  const hist = [
    {
      date: new Date().toISOString(),
      action: prog.statut === "BROUILLON" ? "BROUILLON" : "SOUMISSION",
      auteur: auteurInfo?.nom_complet || prog.demandeur_nom || "Client",
      statut_nouveau: prog.statut || "EN_ATTENTE",
      motif: prog.objet_demande || prog.objet || "Demande initiale de programme de bons",
    },
  ];

  const row = {
    ...prog,
    id,
    station_id: stationId,
    numero_programme,
    statut: prog.statut || "EN_ATTENTE",
    mode_gestion: prog.mode_gestion || "VOLUME_GLOBAL",
    volume_demande: volDemand,
    volume_demande_l: volDemand,
    volume_total_demande: volDemand,
    volume_autorise: volAuto,
    volume_autorise_l: volAuto,
    volume_total_accorde: volAuto,
    volume_consomme: volConso,
    volume_consomme_l: volConso,
    volume_restant: volRestant,
    volume_restant_l: volRestant,
    nb_passages: n(prog.nb_passages || 0),
    transporteurs: Array.isArray(prog.transporteurs)
      ? prog.transporteurs.map((t, idx) => {
          const tAlloue = n(t.volume_autorise ?? t.volume_alloue_l ?? t.volume_demande ?? t.volume_demande_l ?? 0);
          const tConso = n(t.volume_consomme ?? t.volume_consomme_l ?? 0);
          return {
            ...t,
            id: t.id || `tr-${Date.now()}-${idx}`,
            volume_autorise: tAlloue,
            volume_alloue_l: tAlloue,
            volume_consomme: tConso,
            volume_consomme_l: tConso,
            volume_restant: Math.max(0, tAlloue - tConso),
            volume_restant_l: Math.max(0, tAlloue - tConso),
            actif: t.actif !== false,
          };
        })
      : [],
    historique_validations: hist,
    historique_decisions: hist,
    created_at: prog.created_at || new Date().toISOString(),
    maj_le: new Date().toISOString(),
  };

  await db.programmes_bons.put(row);
  const sb = getSupabase();
  if (sb) {
    const isUUID = (str) => typeof str === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);
    let cloudStationId = isUUID(stationId) ? stationId : null;
    if (!cloudStationId) {
      const ref = await getLocalRef();
      const match = (ref.stations || []).find((s) => rowMatchesStation(s, stationId, ref.stations));
      if (match && isUUID(match.id)) cloudStationId = match.id;
      else {
        const firstWithUuid = (ref.stations || []).find((s) => isUUID(s.id));
        if (firstWithUuid) cloudStationId = firstWithUuid.id;
      }
    }
    const cloudRow = {
      id: isUUID(row.id) ? row.id : uuid(),
      station_id: isUUID(cloudStationId) ? cloudStationId : undefined,
      client_code: row.client_code,
      numero_programme: row.numero_programme,
      objet: row.objet_demande || row.objet || "Demande programme",
      date_debut: row.date_debut,
      date_fin: row.date_fin,
      type_carburant: row.produit || row.type_carburant || "GASOIL",
      volume_total_demande: volDemand,
      volume_total_accorde: volAuto,
      mode_gestion: row.mode_gestion || "global",
      statut: (row.statut || "en_attente").toLowerCase(),
      transporteurs: row.transporteurs || [],
      conditions_particulieres: row.conditions_particulieres || "",
      payload: row,
      created_at: row.created_at,
      maj_le: row.maj_le,
    };
    if (cloudRow.station_id) {
      sb.from("programmes_bons").insert(cloudRow).catch((err) => console.warn("Supabase insert programme_bons:", err));
    }
  }
  return { ok: true, programme: row };
}

export async function updateProgrammeBons(id, patch, auteurInfo = null) {
  await ensureLocalSeed();
  const existing = await db.programmes_bons.get(id);
  if (!existing) return { ok: false, error: "Programme introuvable" };

  const ancienStatut = existing.statut;
  const nouveauStatut = patch.nouveau_statut || patch.statut || ancienStatut;

  const totalAuto = patch.volume_autorise != null
    ? n(patch.volume_autorise)
    : patch.volume_autorise_l != null
    ? n(patch.volume_autorise_l)
    : patch.volume_total_accorde != null
    ? n(patch.volume_total_accorde)
    : n(existing.volume_autorise ?? existing.volume_autorise_l ?? existing.volume_demande);

  const totalConso = n(existing.volume_consomme ?? existing.volume_consomme_l ?? 0);
  const totalRestant = Math.max(0, totalAuto - totalConso);

  const hist = Array.isArray(existing.historique_decisions || existing.historique_validations)
    ? [...(existing.historique_decisions || existing.historique_validations)]
    : [];

  if (patch.action_log || ancienStatut !== nouveauStatut || patch.motif_action || patch.motif) {
    hist.push({
      date: new Date().toISOString(),
      action: patch.action_log || (ancienStatut !== nouveauStatut ? `STATUT_${nouveauStatut}` : "MISE_A_JOUR"),
      auteur: auteurInfo?.nom_complet || patch.instruction_par_nom || "Gérant",
      statut_precedent: ancienStatut,
      statut_nouveau: nouveauStatut,
      motif: patch.motif || patch.motif_action || patch.motif_refus || patch.conditions_particulieres || "",
    });
  }

  const updatedTransporteurs = Array.isArray(patch.transporteurs || existing.transporteurs)
    ? (patch.transporteurs || existing.transporteurs).map((t, idx) => {
        const tAlloue = n(t.volume_autorise ?? t.volume_alloue_l ?? t.volume_demande ?? t.volume_demande_l ?? 0);
        const tConso = n(t.volume_consomme ?? t.volume_consomme_l ?? 0);
        return {
          ...t,
          id: t.id || `tr-${Date.now()}-${idx}`,
          volume_autorise: tAlloue,
          volume_alloue_l: tAlloue,
          volume_consomme: tConso,
          volume_consomme_l: tConso,
          volume_restant: Math.max(0, tAlloue - tConso),
          volume_restant_l: Math.max(0, tAlloue - tConso),
          actif: t.actif !== false,
        };
      })
    : [];

  const updated = {
    ...existing,
    ...patch,
    id,
    statut: nouveauStatut,
    volume_autorise: totalAuto,
    volume_autorise_l: totalAuto,
    volume_total_accorde: totalAuto,
    volume_consomme: totalConso,
    volume_consomme_l: totalConso,
    volume_restant: totalRestant,
    volume_restant_l: totalRestant,
    transporteurs: updatedTransporteurs,
    historique_validations: hist,
    historique_decisions: hist,
    maj_le: new Date().toISOString(),
  };

  await db.programmes_bons.put(updated);
  const sb = getSupabase();
  if (sb) {
    const isUUID = (str) => typeof str === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);
    if (isUUID(id)) {
      const cloudPatch = {
        maj_le: updated.maj_le,
        statut: (updated.statut || "").toLowerCase(),
        volume_total_accorde: totalAuto,
        transporteurs: updated.transporteurs || [],
        conditions_particulieres: updated.conditions_particulieres || "",
        payload: updated,
      };
      sb.from("programmes_bons").update(cloudPatch).eq("id", id).catch(() => {});
    }
  }
  return { ok: true, programme: updated };
}

/**
 * Impute une consommation réelle de carburant à la pompe sur un programme de bons
 */
export async function imputerConsommationProgramme({
  programme_id,
  transporteur_id = null,
  immatriculation = "",
  produit = "GASOIL",
  volume_litres = 0,
  bon_id = null,
  numero_bon = "",
  pompiste_id = "",
  pompiste_nom = "Pompiste",
  station_id = "st-hann",
  date = todayISO(),
  commentaire = "",
}) {
  await ensureLocalSeed();
  const prog = await db.programmes_bons.get(programme_id);
  if (!prog) return { ok: false, error: "Programme de bons introuvable" };

  const vol = n(volume_litres);
  if (vol <= 0) return { ok: false, error: "Volume de distribution invalide" };

  const check = verifierEligibiliteDistribution(prog, {
    transporteur_id,
    immatriculation,
    produit,
    volume_souhaite: vol,
    date_distribution: date,
  });

  if (!check.eligible) {
    return { ok: false, error: check.motif || check.erreur || "Distribution non autorisée sur ce programme" };
  }

  const newConsoProg = n(prog.volume_consomme ?? prog.volume_consomme_l ?? 0) + vol;
  const totalAutorise = n(prog.volume_autorise ?? prog.volume_autorise_l ?? prog.volume_demande ?? prog.volume_demande_l ?? 0);
  const newRestantProg = Math.max(0, totalAutorise - newConsoProg);
  const estEpuise = newRestantProg <= 0;

  // Mise à jour des transporteurs
  const transporteurs = Array.isArray(prog.transporteurs) ? [...prog.transporteurs] : [];
  let transUpdated = null;
  const updatedTransporteurs = transporteurs.map((t) => {
    const matchId = transporteur_id && t.id === transporteur_id;
    const matchImmat = immatriculation && (t.immatriculation || "").trim().toUpperCase() === immatriculation.trim().toUpperCase();
    if (matchId || matchImmat) {
      const consoT = n(t.volume_consomme ?? t.volume_consomme_l ?? 0) + vol;
      const alloueT = n(t.volume_autorise ?? t.volume_alloue_l ?? t.volume_demande ?? t.volume_demande_l ?? 0);
      transUpdated = {
        ...t,
        volume_autorise: alloueT,
        volume_alloue_l: alloueT,
        volume_consomme: consoT,
        volume_consomme_l: consoT,
        volume_restant: Math.max(0, alloueT - consoT),
        volume_restant_l: Math.max(0, alloueT - consoT),
        dernier_passage_date: date,
      };
      return transUpdated;
    }
    return t;
  });

  const updatedProgramme = {
    ...prog,
    volume_autorise: totalAutorise,
    volume_autorise_l: totalAutorise,
    volume_consomme: newConsoProg,
    volume_consomme_l: newConsoProg,
    volume_restant: newRestantProg,
    volume_restant_l: newRestantProg,
    nb_passages: n(prog.nb_passages || 0) + 1,
    derniere_consommation_date: date,
    statut: estEpuise ? "EPUISE" : prog.statut,
    transporteurs: updatedTransporteurs,
    maj_le: new Date().toISOString(),
  };

  await db.programmes_bons.put(updatedProgramme);

  // Enregistrement de la ligne de consommation détaillée
  const consoRow = {
    id: uuid(),
    programme_id,
    numero_programme: prog.numero_programme,
    station_id: station_id || prog.station_id,
    client_code: prog.client_code,
    client_nom: prog.client_nom,
    transporteur_id: transUpdated?.id || transporteur_id || "",
    transporteur_nom: transUpdated?.nom_prenom || "Chauffeur",
    immatriculation: immatriculation || transUpdated?.immatriculation || "",
    produit: produit || prog.produit,
    volume_litres: vol,
    solde_avant_l: check.solde_restant_l,
    solde_apres_l: newRestantProg,
    bon_id: bon_id || null,
    numero_bon: numero_bon || "",
    bon_numero: numero_bon || "",
    pompiste_id,
    pompiste_nom,
    date: date || todayISO(),
    commentaire: commentaire || "",
    created_at: new Date().toISOString(),
  };

  await db.consommations_programmes.put(consoRow);

  const sb = getSupabase();
  if (sb) {
    sb.from("programmes_bons").upsert(updatedProgramme).catch(() => {});
    sb.from("consommations_programmes").insert(consoRow).catch(() => {});
  }

  return { ok: true, programme: updatedProgramme, consommation: consoRow };
}

/**
 * Liste les consommations réelles rattachées à un programme ou à un client
 */
export async function listConsommationsProgramme(progIdOrFilter, clientCode = null) {
  await ensureLocalSeed();
  let pid = progIdOrFilter;
  let clCode = clientCode;
  if (typeof progIdOrFilter === "object" && progIdOrFilter !== null) {
    pid = progIdOrFilter.programme_id || null;
    clCode = progIdOrFilter.client_code || null;
  }
  let rows = await db.consommations_programmes.toArray();
  if (pid) rows = rows.filter((c) => c.programme_id === pid);
  if (clCode) rows = rows.filter((c) => c.client_code === clCode);
  return rows.sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.created_at || "").localeCompare(a.created_at || ""));
}

export async function createFournisseur(f) { return saveMetierRow("fournisseurs", f); }
export async function updateFournisseur(id, patch) { return saveMetierRow("fournisseurs", { ...patch, id }); }
export async function deleteFournisseur(id) { return deleteMetierRow("fournisseurs", id); }
export async function listFournisseurs(stationId) { return listMetier("fournisseurs", stationId); }
export async function createAchat(a) { return saveMetierRow("achats", a); }
export async function updateAchat(id, patch) { return saveMetierRow("achats", { ...patch, id }); }
export async function deleteAchat(id) { return deleteMetierRow("achats", id); }
export async function listAchats(stationId) { return listMetier("achats", stationId); }
export async function createDepense(d) { return saveMetierRow("depenses", { ...d, montant: n(d.montant) }); }
export async function updateDepense(id, patch) { return saveMetierRow("depenses", { ...patch, id }); }
export async function deleteDepense(id) { return deleteMetierRow("depenses", id); }
export async function listDepenses(stationId, date) {
  const rows = await listMetier("depenses", stationId);
  const filtered = date
    ? rows.filter((r) => (r.date_depense || r.date || "").startsWith(date))
    : rows;
  return filtered.sort((a, b) => (b.date_depense || b.date || "").localeCompare(a.date_depense || a.date || ""));
}
export async function createEquipement(e) { return saveMetierRow("equipements", e); }
export async function updateEquipement(id, patch) { return saveMetierRow("equipements", { ...patch, id }); }
export async function deleteEquipement(id) { return deleteMetierRow("equipements", id); }
export async function listEquipements(stationId) { return listMetier("equipements", stationId); }
export async function createMaintenance(m) { return saveMetierRow("maintenances", m); }
export async function updateMaintenance(id, patch) { return saveMetierRow("maintenances", { ...patch, id }); }
export async function deleteMaintenance(id) { return deleteMetierRow("maintenances", id); }
export async function listMaintenances(stationId) {
  const rows = await listMetier("maintenances", stationId);
  return rows.sort((a, b) => (b.date_maintenance || "").localeCompare(a.date_maintenance || ""));
}
export async function createIncident(x) { return saveMetierRow("incidents", x); }
export async function updateIncident(id, patch) { return saveMetierRow("incidents", { ...patch, id }); }
export async function deleteIncident(id) { return deleteMetierRow("incidents", id); }
export async function listIncidents(stationId) {
  const rows = await listMetier("incidents", stationId);
  return rows.sort((a, b) => (b.date_incident || "").localeCompare(a.date_incident || ""));
}
export async function createSessionCaisse(s) { return saveMetierRow("sessions_caisse", s); }
export async function updateSessionCaisse(id, patch) { return saveMetierRow("sessions_caisse", { ...patch, id }); }
export async function listSessionsCaisse(stationId) { return listMetier("sessions_caisse", stationId); }

export { referentielFromSeed };

export const saveDepense = createDepense;

// ── Demandes de régularisation pompiste ──────────────────────────────────────

/**
 * Types de demande de régularisation qu'un pompiste peut soumettre au gérant
 */
export const TYPES_DEMANDE_REGULARISATION = {
  SERVICE_PARTIEL:        { code: "SERVICE_PARTIEL",        label: "Service partiel — solde à conserver",    icon: "⚡" },
  VEHICULE_ABSENT:        { code: "VEHICULE_ABSENT",        label: "Véhicule absent / non présenté",          icon: "🚫" },
  VEHICULE_REPASSAGE:     { code: "VEHICULE_REPASSAGE",     label: "Reprise sur solde restant",               icon: "🔄" },
  DEPASSEMENT_DEMANDE:    { code: "DEPASSEMENT_DEMANDE",    label: "Demande de volume supplémentaire",        icon: "⬆️" },
  CORRECTION_OPERATION:   { code: "CORRECTION_OPERATION",   label: "Correction d'une opération enregistrée", icon: "✏️" },
  ANNULATION_OPERATION:   { code: "ANNULATION_OPERATION",   label: "Annulation d'une opération",             icon: "🚫" },
  CLOTURE_SOLDE:          { code: "CLOTURE_SOLDE",          label: "Clôture du solde non consommé",          icon: "🔒" },
  CHANGEMENT_VEHICULE:    { code: "CHANGEMENT_VEHICULE",    label: "Changement de véhicule",                 icon: "🔀" },
  PROLONGATION:           { code: "PROLONGATION",           label: "Prolongation de validité",               icon: "📅" },
  ANOMALIE:               { code: "ANOMALIE",               label: "Signalement d'anomalie",                 icon: "⚠️" },
  AUTRE:                  { code: "AUTRE",                  label: "Autre situation",                        icon: "💬" },
};

export const STATUTS_DEMANDE = {
  EN_ATTENTE:    { code: "EN_ATTENTE",    label: "En attente",          color: "bg-yellow-100 text-yellow-800" },
  ACCEPTEE:      { code: "ACCEPTEE",      label: "Acceptée",            color: "bg-green-100 text-green-800"  },
  REFUSEE:       { code: "REFUSEE",       label: "Refusée",             color: "bg-red-100 text-red-800"      },
  INFO_DEMANDEE: { code: "INFO_DEMANDEE", label: "Infos complémentaires demandées", color: "bg-blue-100 text-blue-800" },
  TRAITEE:       { code: "TRAITEE",       label: "Traitée",             color: "bg-gray-100 text-gray-700"    },
};

/**
 * Crée une demande de régularisation soumise par le pompiste au gérant
 */
export async function createDemandeRegularisation({
  programme_id,
  numero_programme = "",
  station_id = "st-hann",
  client_code = "",
  client_nom = "",
  pompiste_id = "",
  pompiste_nom = "Pompiste",
  type_demande = "AUTRE",
  immatriculation = "",
  transporteur_id = null,
  transporteur_nom = "",
  volume_autorise = 0,
  volume_servi = 0,
  volume_restant = 0,
  volume_demande_supp = 0,
  motif = "",
  commentaire = "",
  consommation_id = null,
  date = null,
}) {
  await ensureLocalSeed();
  const id = uuid();
  const now = new Date().toISOString();
  const row = {
    id,
    programme_id,
    numero_programme,
    station_id,
    client_code,
    client_nom,
    pompiste_id,
    pompiste_nom,
    type_demande,
    immatriculation,
    transporteur_id,
    transporteur_nom,
    volume_autorise: n(volume_autorise),
    volume_servi: n(volume_servi),
    volume_restant: n(volume_restant),
    volume_demande_supp: n(volume_demande_supp),
    motif,
    commentaire,
    consommation_id,
    statut: "EN_ATTENTE",
    date: date || todayISO(),
    reponse_gerant: null,
    reponse_date: null,
    reponse_par: null,
    created_at: now,
    maj_le: now,
  };
  await db.demandes_regularisation.put(row);

  // Sync Supabase async
  const sb = getSupabase();
  if (sb) {
    sb.from("demandes_regularisation").insert(row).catch(() => {});
  }
  return { ok: true, demande: row };
}

/**
 * Lister les demandes de régularisation (filtrable par programme, pompiste, station, statut)
 */
export async function listDemandesRegularisation(opts = {}) {
  await ensureLocalSeed();
  const { programme_id, pompiste_id, station_id: sid, statut } = opts;

  // Tenter sync Supabase
  const sb = getSupabase();
  if (sb && sid) {
    try {
      let q = sb.from("demandes_regularisation").select("*").eq("station_id", sid).order("created_at", { ascending: false });
      if (programme_id) q = q.eq("programme_id", programme_id);
      if (pompiste_id)  q = q.eq("pompiste_id", pompiste_id);
      if (statut)       q = q.eq("statut", statut);
      const { data } = await q;
      if (Array.isArray(data) && data.length > 0) {
        await db.demandes_regularisation.bulkPut(data);
      }
    } catch (e) {
      console.warn("Sync demandes_regularisation:", e);
    }
  }

  let rows = await db.demandes_regularisation.toArray();
  if (programme_id) rows = rows.filter((r) => r.programme_id === programme_id);
  if (pompiste_id)  rows = rows.filter((r) => r.pompiste_id === pompiste_id);
  if (sid)          rows = rows.filter((r) => r.station_id === sid);
  if (statut)       rows = rows.filter((r) => (r.statut || "").toUpperCase() === statut.toUpperCase());
  return rows.sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
}

/**
 * Traitement d'une demande par le gérant (accepter, refuser, demander infos)
 */
export async function traiterDemandeRegularisation(id, { statut, reponse_gerant, reponse_par = "Gérant", patch_programme = null }) {
  await ensureLocalSeed();
  const existing = await db.demandes_regularisation.get(id);
  if (!existing) return { ok: false, error: "Demande introuvable" };

  const now = new Date().toISOString();
  const updated = {
    ...existing,
    statut,
    reponse_gerant,
    reponse_date: now,
    reponse_par,
    maj_le: now,
  };
  await db.demandes_regularisation.put(updated);

  const sb = getSupabase();
  if (sb) {
    sb.from("demandes_regularisation").update({
      statut, reponse_gerant, reponse_date: now, reponse_par, maj_le: now,
    }).eq("id", id).catch(() => {});
  }

  // Si le gérant a fourni un patch programme (ex: ajustement volume)
  if (patch_programme && existing.programme_id) {
    await updateProgrammeBons(existing.programme_id, patch_programme);
  }

  return { ok: true, demande: updated };
}

/**
 * Signaler une absence de véhicule sur un programme (crée une consommation de 0 L tracée)
 */
export async function signalerAbsenceVehicule({
  programme_id,
  immatriculation = "",
  transporteur_id = null,
  pompiste_id = "",
  pompiste_nom = "Pompiste",
  station_id = "st-hann",
  motif = "Véhicule non présenté",
  date = null,
}) {
  await ensureLocalSeed();
  const prog = await db.programmes_bons.get(programme_id);
  if (!prog) return { ok: false, error: "Programme introuvable" };

  const id = uuid();
  const now = new Date().toISOString();
  const absenceRow = {
    id,
    programme_id,
    numero_programme: prog.numero_programme || "",
    station_id,
    client_code: prog.client_code || "",
    client_nom: prog.client_nom || "",
    transporteur_id: transporteur_id || null,
    immatriculation,
    produit: prog.produit || prog.type_carburant || "GASOIL",
    volume_litres: 0,                   // 0 L — absence tracée
    solde_avant_l: null,
    solde_apres_l: null,
    pompiste_id,
    pompiste_nom,
    type_operation: "ABSENCE",
    commentaire: motif,
    date: date || todayISO(),
    created_at: now,
  };

  await db.consommations_programmes.put(absenceRow);
  const sb = getSupabase();
  if (sb) {
    sb.from("consommations_programmes").insert(absenceRow).catch(() => {});
  }
  return { ok: true, absence: absenceRow };
}

export async function syncBonsFromDescente(descenteRow) {
  if (!descenteRow || !Array.isArray(descenteRow.bons) || descenteRow.bons.length === 0) return;
  try {
    for (const b of descenteRow.bons) {
      // Ne plus sauter les bons sans client — on les garde avec code DIVERS
      const numeroBon = b.numero_bon || `BON-${(descenteRow.id || "x").slice(0, 6)}-${Date.now()}`;
      const incomingCode = b.client_code || "";
      const bonIdHint = incomingCode && incomingCode !== "DIVERS" ? incomingCode : "DIVERS";
      const bonId = b.id || `bon-${bonIdHint}-${numeroBon}`;
      const existing = await db.bons_carburant.get(bonId);
      const mt = n(b.montant);
      // Ignorer les vrais bons vides (montant 0 ET pas de numéro bon)
      if (mt <= 0 && !b.numero_bon) continue;
      const attribue = incomingCode && incomingCode !== "DIVERS"
        ? { client_code: incomingCode, client_nom: b.client_nom || incomingCode }
        : existing?.client_code && existing.client_code !== "DIVERS"
          ? { client_code: existing.client_code, client_nom: existing.client_nom || existing.client_code }
          : { client_code: incomingCode || "DIVERS", client_nom: b.client_nom || existing?.client_nom || "Client divers" };
      const regle = n(existing?.montant_regle ?? b.montant_regle ?? 0);
      const reste = Math.max(0, mt - regle);
      const statut = regle >= mt && mt > 0 ? "REGLE" : regle > 0 ? "PARTIELLEMENT_REGLE" : "NON_REGLE";

      const row = {
        id: bonId,
        station_id: descenteRow.station_id || "st-hann",
        client_code: attribue.client_code,
        client_nom: attribue.client_nom,
        numero_bon: numeroBon,
        immatriculation: b.immatriculation || b.vehicule || "",
        observations: b.observation || b.observations || "",
        date: b.date || descenteRow.date || todayISO(),
        produit: b.produit || "GASOIL",
        volume_litres: n(b.volume_litres || b.litres || 0),
        prix_unitaire: n(b.prix_unitaire || 0),
        montant: mt,
        montant_regle: regle,
        reste_a_payer: reste,
        statut_paiement: statut,
        historique_reglements: existing?.historique_reglements || [],
        attribue_par: existing?.attribue_par,
        pompiste_id: descenteRow.pompiste_id || "",
        pompiste_nom: descenteRow.pompiste_nom || "Pompiste",
        descente_id: descenteRow.id,
        descente_numero: descenteRow.numero || "",
        programme_id: b.programme_id || null,
        programme_numero: b.programme_numero || "",
        transporteur_id: b.transporteur_id || "",
        transporteur_nom: b.transporteur_nom || "",
        created_at: b.created_at || descenteRow.created_at || new Date().toISOString(),
      };
      await db.bons_carburant.put(row);

      // Si rattaché à un programme de bons, imputer automatiquement la consommation
      if (b.programme_id && n(b.volume_litres) > 0) {
        try {
          const dejaImpute = await db.consommations_programmes.where("bon_id").equals(bonId).first();
          if (!dejaImpute) {
            await imputerConsommationProgramme({
              programme_id: b.programme_id,
              transporteur_id: b.transporteur_id,
              immatriculation: b.immatriculation || b.vehicule || "",
              produit: b.produit || "GASOIL",
              volume_litres: n(b.volume_litres),
              bon_id: bonId,
              numero_bon: numeroBon,
              pompiste_id: descenteRow.pompiste_id || "",
              pompiste_nom: descenteRow.pompiste_nom || "Pompiste",
              station_id: descenteRow.station_id || "st-hann",
              date: b.date || descenteRow.date || todayISO(),
              commentaire: b.observation || "",
            });
          }
        } catch (errConso) {
          console.warn("Notice: imputation automatique programme", errConso);
        }
      }
    }
  } catch (err) {
    console.warn("Notice: syncBonsFromDescente", err);
  }
}

/** Vue gérant : liste TOUS les bons de la station (toutes descentes confondues) */
export async function listTousBonsStation(stationId) {
  await ensureLocalSeed();
  // Re-synchroniser depuis toutes les descentes pour s'assurer d'avoir les bons à jour
  const allDescentes = await db.descentes.toArray();
  const stations = await stationsDuReferentiel();
  for (const d of allDescentes) {
    if (!stationId || rowMatchesStation(d, stationId, stations)) {
      if (Array.isArray(d.bons) && d.bons.length > 0) {
        await syncBonsFromDescente(d);
      }
    }
  }
  let rows = await db.bons_carburant.toArray();
  if (stationId) rows = rows.filter((b) => rowMatchesStation(b, stationId, stations));
  return rows.sort(
    (a, b) => (b.date || "").localeCompare(a.date || "") || (b.created_at || "").localeCompare(a.created_at || "")
  );
}

/** Gérant : attribuer un bon DIVERS à un client identifié */
export async function attribuerBonClient(bonId, clientCode, clientNom) {
  await ensureLocalSeed();
  const bon = await db.bons_carburant.get(bonId);
  if (!bon) return { error: "Bon introuvable" };
  if (!clientCode || clientCode === "DIVERS") return { error: "Client identifié requis" };

  const etaitAnonyme = !bon.client_code || bon.client_code === "DIVERS";
  const updated = {
    ...bon,
    client_code: clientCode,
    client_nom: clientNom || clientCode,
    attribue_par: "gerant",
    maj_le: new Date().toISOString(),
  };
  await db.bons_carburant.put(updated);

  if (bon.descente_id) {
    const descente = await db.descentes.get(bon.descente_id);
    if (descente && Array.isArray(descente.bons)) {
      const bons = descente.bons.map((b) =>
        b.id === bonId ? { ...b, client_code: clientCode, client_nom: clientNom || clientCode } : b
      );
      await db.descentes.put({ ...descente, bons, maj_le: new Date().toISOString() });
    }
  }

  if (etaitAnonyme && n(bon.montant) > 0) {
    const litStr = n(bon.volume_litres) > 0 ? ` (${bon.volume_litres} L)` : "";
    await saveOperationCredit({
      client_code: clientCode,
      station_id: bon.station_id || "st-hann",
      date_op: bon.date || todayISO(),
      matricule: `Bon ${bon.numero_bon || bonId}${litStr} (attribué gérant)`,
      volume_l: n(bon.volume_litres),
      valeur_cons: n(bon.montant),
      depot: 0,
    });
  }

  return { ok: true };
}

// ── VAGUE 2 : CRUD Descentes pompistes (§2 & §37) ──
export async function createDescente(d) {
  const res = await saveOpRow("descentes", { ...d, statut: d.statut || "EN_COURS" });
  if (res.row) {
    await syncBonsFromDescente(res.row);
  }
  return { ok: true, descente: res.row, pending: res.pending };
}

export async function updateDescente(id, patch) {
  const existing = (await db.descentes.get(id)) || {};
  const res = await saveOpRow("descentes", { ...existing, ...patch, id });
  if (res.row) {
    await syncBonsFromDescente(res.row);
  }
  return { ok: true, descente: res.row, pending: res.pending };
}

export async function listDescentes(stationId, date, operateurId) {
  await ensureLocalSeed();
  const sb = getSupabase();
  if (sb) {
    try {
      let query = sb
        .from("descentes_pompistes")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(500);
      if (date) query = query.eq("date", date);
      const { data, error } = await query;
      if (!error && Array.isArray(data)) {
        for (const row of data) {
          const payload = row.payload || {};
          const fullRow = {
            ...payload,
            id: row.id,
            station_id: row.station_id || payload.station_id,
            date: row.date || payload.date,
            statut: row.statut || payload.statut || "EN_COURS",
            pompiste_id: row.pompiste_id || payload.pompiste_id,
            created_at: row.created_at || payload.created_at,
            maj_le: row.maj_le || payload.maj_le,
          };
          try {
            await db.descentes.put(fullRow);
            if (Array.isArray(fullRow.bons) && fullRow.bons.length > 0) {
              await syncBonsFromDescente(fullRow);
            }
          } catch {}
        }
      }
    } catch (e) {
      console.warn("Notice: sync cloud descentes", e);
    }
  }

  let rows = await db.descentes.toArray();
  const stations = await stationsDuReferentiel();
  if (stationId) rows = rows.filter((d) => rowMatchesStation(d, stationId, stations));
  if (date) rows = rows.filter((d) => d.date === date);
  // Visibilité restreinte : un pompiste ne voit que ses propres descentes
  if (operateurId) {
    rows = rows.filter(
      (d) =>
        d.pompiste_id === operateurId ||
        d.user_id === operateurId ||
        d.operateur_id === operateurId
    );
  }
  return rows.sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
}

export async function getDescente(id) {
  return db.descentes.get(id);
}

// ── VAGUE 2++ : Suivi & Règlements des Bons de Carburant (Gérant) ──

export async function listBonsClient(clientCode, stationId) {
  await ensureLocalSeed();
  if (!clientCode) return [];

  // Récupérer les bons enregistrés dans bons_carburant
  let rows = await db.bons_carburant.where("client_code").equals(clientCode).toArray();

  // Rétrocompatibilité et synchronisation automatique depuis les descentes existantes
  if (rows.length === 0) {
    const allDescentes = await db.descentes.toArray();
    for (const d of allDescentes) {
      if (Array.isArray(d.bons) && d.bons.some((b) => b.client_code === clientCode)) {
        await syncBonsFromDescente(d);
      }
    }
    rows = await db.bons_carburant.where("client_code").equals(clientCode).toArray();
  }

  // Filtrer par station si demandé
  if (stationId) {
    rows = rows.filter((b) => !b.station_id || b.station_id === stationId);
  }

  return rows.sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.created_at || "").localeCompare(a.created_at || ""));
}

export async function saveBonCarburant(bon) {
  await ensureLocalSeed();
  const id = bon.id || uuid();
  const mt = n(bon.montant);
  const regle = n(bon.montant_regle || 0);
  const reste = Math.max(0, mt - regle);
  const statut = regle >= mt && mt > 0 ? "REGLE" : regle > 0 ? "PARTIELLEMENT_REGLE" : "NON_REGLE";

  const row = {
    ...bon,
    id,
    montant: mt,
    montant_regle: regle,
    reste_a_payer: reste,
    statut_paiement: bon.statut_paiement || statut,
    created_at: bon.created_at || new Date().toISOString(),
  };

  await db.bons_carburant.put(row);
  return { ok: true, bon: row };
}

export async function reglerBonsClient({
  client_code,
  station_id,
  date,
  montant_total_recu,
  mode_paiement,
  reference,
  allocations = [],
  operateur,
}) {
  await ensureLocalSeed();
  const mtRecu = n(montant_total_recu);
  if (mtRecu <= 0) return { error: "Le montant reçu doit être supérieur à zéro" };
  if (!client_code) return { error: "Code client requis" };

  const bonsModifies = [];
  const recapNomsBons = [];

  for (const alloc of allocations) {
    const bonId = alloc.bon_id;
    const aVerser = n(alloc.montant_alloue);
    if (aVerser <= 0) continue;

    const bon = await db.bons_carburant.get(bonId);
    if (!bon) continue;

    const ancienRegle = n(bon.montant_regle || 0);
    const nouveauRegle = ancienRegle + aVerser;
    const reste = Math.max(0, n(bon.montant) - nouveauRegle);
    const nouveauStatut = reste <= 0 ? "REGLE" : "PARTIELLEMENT_REGLE";

    const reglementHistorique = {
      date: date || todayISO(),
      montant: aVerser,
      mode: mode_paiement || "ESPECES",
      reference: reference || "",
      operateur: operateur || "Gérant",
      created_at: new Date().toISOString(),
    };

    const historique = Array.isArray(bon.historique_reglements)
      ? [...bon.historique_reglements, reglementHistorique]
      : [reglementHistorique];

    const updated = {
      ...bon,
      montant_regle: nouveauRegle,
      reste_a_payer: reste,
      statut_paiement: nouveauStatut,
      historique_reglements: historique,
      maj_le: new Date().toISOString(),
    };

    await db.bons_carburant.put(updated);
    bonsModifies.push(updated);
    recapNomsBons.push(`${bon.numero_bon || bonId} (${F(aVerser)} F)`);
  }

  // Enregistrer l'opération de crédit (dépôt qui compense la consommation)
  const detailBons = recapNomsBons.length > 0 ? ` [Bons: ${recapNomsBons.join(", ")}]` : "";
  const refText = reference ? ` - Réf: ${reference}` : "";
  const matricule = `Règlement ${mode_paiement || "ESPECES"}${refText}${detailBons}`;

  await saveOperationCredit({
    client_code,
    station_id: station_id || "st-hann",
    date_op: date || todayISO(),
    matricule,
    volume_l: 0,
    valeur_cons: 0,
    depot: mtRecu,
  });

  return {
    ok: true,
    montant_recu: mtRecu,
    bons_modifies: bonsModifies,
    message: `Règlement de ${F(mtRecu)} FCFA enregistré avec succès pour ${bonsModifies.length} bon(s).`,
  };
}

/** Détecte le mode de paiement utilisé lors d'un règlement client */
export function detecterModeReglement(matricule) {
  const m = String(matricule || "").toUpperCase();
  if (m.includes("WAVE")) return "WAVE";
  if (m.includes("ORANGE") || m.includes(" OM") || m.includes("OM ") || m.startsWith("OM")) return "OM";
  if (m.includes("CHEQUE") || m.includes("CHQ")) return "CHEQUE";
  if (m.includes("VIREMENT") || m.includes("VIR")) return "VIREMENT";
  if (m.includes("TICKET")) return "TICKETS";
  if (m.includes("TPE") || m.includes("CB") || m.includes("CARTE")) return "CB";
  return "ESPECES";
}

/** Liste tous les règlements / encaissements de crédits et bons clients pour une station et une date */
export async function listReglementsCreditJour(stationId, date) {
  await ensureLocalSeed();
  let rows = await db.operations_credit.toArray().catch(() => []);
  const stations = await stationsDuReferentiel();
  if (stationId) rows = rows.filter((r) => rowMatchesStation(r, stationId, stations));
  if (date) rows = rows.filter((r) => (r.date_op || "").startsWith(date));
  return rows
    .filter((r) => n(r.depot) > 0)
    .map((r) => ({
      ...r,
      mode_paiement: detecterModeReglement(r.matricule),
    }))
    .sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
}

// ── VAGUE 2 : CRUD Lavage (§2 & §37) ──
export async function createPrestationLavage(p) {
  const res = await saveOpRow("prestations_lavage", p);
  return { ok: true, prestation: res.row, pending: res.pending };
}

export async function listPrestationsLavage(stationId, date, operateurId) {
  await ensureLocalSeed();
  const sb = getSupabase();
  if (sb) {
    try {
      let query = sb
        .from("prestations_lavage")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(500);
      if (date) query = query.eq("date", date);
      const { data, error } = await query;
      if (!error && Array.isArray(data)) {
        for (const row of data) {
          const payload = row.payload || row;
          const fullRow = {
            ...payload,
            id: row.id,
            station_id: row.station_id || payload.station_id,
            date: row.date || payload.date,
            statut: row.statut || payload.statut,
            created_at: row.created_at || payload.created_at,
            maj_le: row.maj_le || payload.maj_le,
          };
          try { await db.prestations_lavage.put(fullRow); } catch {}
        }
      }
    } catch (e) {
      console.warn("Notice: sync cloud lavage", e);
    }
  }

  let rows = await db.prestations_lavage.toArray();
  const stations = await stationsDuReferentiel();
  if (stationId) rows = rows.filter((p) => rowMatchesStation(p, stationId, stations));
  if (date) rows = rows.filter((p) => p.date === date);
  // Visibilité restreinte : un agent de lavage ne voit que ses propres prestations
  if (operateurId) {
    rows = rows.filter(
      (p) =>
        p.operateur_id === operateurId ||
        p.user_id === operateurId ||
        p.agent_id === operateurId
    );
  }
  return rows.sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
}

export async function deletePrestationLavage(id) {
  return deleteMetierRow("prestations_lavage", id);
}

// ── LAVAGE PRO (VAGUE 4) — Packs, Services, Baies, Workflow, Promotions, Bons ──

/** Retourne tous les packs actifs pour une station (ou globaux) */
export async function listWashPacks(stationId) {
  try {
    await ensureLocalSeed();
    let rows = await db.wash_packs.toArray().catch(() => []);
    if (!rows || rows.length === 0) {
      const ref = await getLocalRef();
      const source = (ref.wash_packs && ref.wash_packs.length > 0) ? ref.wash_packs : SEED_WASH_PACKS;
      const defaults = (source || []).map((p) => ({
        ...p,
        station_id: null,
      }));
      if (defaults.length > 0) {
        await db.wash_packs.bulkPut(defaults).catch(() => {});
        rows = defaults;
      }
    }
    let filtered = rows;
    if (stationId) {
      const matched = rows.filter((p) => !p.station_id || p.station_id === stationId);
      if (matched.length > 0) {
        filtered = matched;
      } else {
        filtered = rows.filter((p) => !p.station_id);
        if (filtered.length === 0) {
          filtered = SEED_WASH_PACKS;
        }
      }
    }
    const result = (filtered && filtered.length > 0 ? filtered : SEED_WASH_PACKS)
      .filter((p) => p.actif !== false)
      .sort((a, b) => (a.ordre || 0) - (b.ordre || 0));
    return result;
  } catch (err) {
    console.warn("listWashPacks fallback to SEED_WASH_PACKS:", err);
    return SEED_WASH_PACKS.filter((p) => p.actif !== false).sort((a, b) => (a.ordre || 0) - (b.ordre || 0));
  }
}

export async function saveWashPack(pack) {
  const res = await saveOpRow("wash_packs", pack);
  return { ok: true, pack: res.row, pending: res.pending };
}

export async function deleteWashPack(id) {
  return deleteMetierRow("wash_packs", id);
}

/** Retourne tous les services/prestations du catalogue */
export async function listWashServices(stationId) {
  try {
    await ensureLocalSeed();
    let rows = await db.wash_services.toArray().catch(() => []);
    if (!rows || rows.length === 0) {
      const ref = await getLocalRef();
      const source = (ref.wash_services && ref.wash_services.length > 0) ? ref.wash_services : SEED_WASH_SERVICES;
      const defaults = (source || []).map((s) => ({
        ...s,
        station_id: null,
      }));
      if (defaults.length > 0) {
        await db.wash_services.bulkPut(defaults).catch(() => {});
        rows = defaults;
      }
    }
    let filtered = rows;
    if (stationId) {
      const matched = rows.filter((s) => !s.station_id || s.station_id === stationId);
      if (matched.length > 0) {
        filtered = matched;
      } else {
        filtered = rows.filter((s) => !s.station_id);
        if (filtered.length === 0) {
          filtered = SEED_WASH_SERVICES;
        }
      }
    }
    const result = (filtered && filtered.length > 0 ? filtered : SEED_WASH_SERVICES).filter((s) => s.actif !== false);
    return result;
  } catch (err) {
    console.warn("listWashServices fallback to SEED_WASH_SERVICES:", err);
    return SEED_WASH_SERVICES.filter((s) => s.actif !== false);
  }
}

export async function saveWashService(svc) {
  const res = await saveOpRow("wash_services", svc);
  return { ok: true, service: res.row, pending: res.pending };
}

/** Retourne la matrice de prix pack × type_véhicule */
export async function listWashPricing(stationId) {
  try {
    await ensureLocalSeed();
    let rows = await db.wash_vehicle_pricing.toArray().catch(() => []);
    if (!rows || rows.length === 0) {
      const ref = await getLocalRef();
      const source = (ref.wash_vehicle_pricing && ref.wash_vehicle_pricing.length > 0) ? ref.wash_vehicle_pricing : SEED_WASH_PRICING;
      const defaults = (source || []).map((r) => ({
        ...r,
        station_id: null,
      }));
      if (defaults.length > 0) {
        await db.wash_vehicle_pricing.bulkPut(defaults).catch(() => {});
        rows = defaults;
      }
    }
    if (stationId) {
      const stationRows = rows.filter((r) => r.station_id === stationId);
      const globalRows = rows.filter((r) => !r.station_id);
      if (stationRows.length > 0) {
        const map = new Map();
        for (const r of globalRows) map.set(`${r.pack_id}_${r.type_vehicule}`, r);
        for (const r of stationRows) map.set(`${r.pack_id}_${r.type_vehicule}`, r);
        return Array.from(map.values());
      }
      if (globalRows.length > 0) {
        return globalRows;
      }
    }
    return rows && rows.length > 0 ? rows : SEED_WASH_PRICING;
  } catch (err) {
    console.warn("listWashPricing fallback to SEED_WASH_PRICING:", err);
    return SEED_WASH_PRICING;
  }
}

export async function saveWashPricing(rows) {
  for (const r of rows) {
    await saveOpRow("wash_vehicle_pricing", r);
  }
  return { ok: true };
}

/** Retourne un objet { packId_typeVehicule: tarif } pour affichage rapide */
export async function getWashPriceMap(stationId) {
  try {
    const pricing = await listWashPricing(stationId);
    const map = {};
    for (const r of (pricing || [])) {
      map[`${r.pack_id}_${r.type_vehicule}`] = r.tarif;
    }
    if (Object.keys(map).length === 0) {
      for (const r of SEED_WASH_PRICING) {
        map[`${r.pack_id}_${r.type_vehicule}`] = r.tarif;
      }
    }
    return map;
  } catch (err) {
    const map = {};
    for (const r of SEED_WASH_PRICING) {
      map[`${r.pack_id}_${r.type_vehicule}`] = r.tarif;
    }
    return map;
  }
}

/** Baies de lavage */
export async function listWashBays(stationId) {
  try {
    await ensureLocalSeed();
    let rows = await db.wash_bays.toArray().catch(() => []);
    if (!rows || rows.length === 0) {
      const ref = await getLocalRef();
      const source = (ref.wash_bays && ref.wash_bays.length > 0)
        ? ref.wash_bays
        : (SEED_WASH_BAYS || []).map((b) => ({
            id: `${stationId || "st"}-${b.code_baie}`,
            station_id: stationId || null,
            code_baie: b.code_baie,
            nom_baie: b.nom_baie,
            actif: b.actif,
          }));
      if (source.length > 0) {
        await db.wash_bays.bulkPut(source).catch(() => {});
        rows = source;
      }
    }
    let filtered = rows;
    if (stationId) {
      const matched = rows.filter((b) => !b.station_id || b.station_id === stationId);
      if (matched.length > 0) filtered = matched;
      else filtered = rows;
    }
    const result = (filtered && filtered.length > 0 ? filtered : SEED_WASH_BAYS).filter((b) => b.actif !== false);
    return result;
  } catch (err) {
    console.warn("listWashBays fallback to SEED_WASH_BAYS:", err);
    return SEED_WASH_BAYS.filter((b) => b.actif !== false);
  }
}

export async function saveWashBay(bay) {
  const res = await saveOpRow("wash_bays", bay);
  return { ok: true, bay: res.row, pending: res.pending };
}

export async function deleteWashBay(id) {
  return deleteMetierRow("wash_bays", id);
}

/**
 * Créer une commande de lavage (enrichie) — compatible backward avec prestations_lavage.
 * Les anciens consommateurs (BilanJournalierSite, Finance) lisent :
 *   montant_total | montant, mode_paiement, agent, type_vehicule
 * On s'assure que tous ces champs sont toujours présents.
 */
export async function createCommandeLavage(data) {
  const {
    station_id, date, agent, type_vehicule, immatriculation = "",
    pack_id = null, pack_nom = null,
    addons = [], // [{ service_id, service_nom, prix_unitaire }]
    montant_pack = 0, montant_addons = 0,
    mode_paiement = "ESPECES",
    client_nom = "", client_tel = "", client_id = null,
    membre_fidelite_id = null, points_gagnes = 0,
    baie_id = null, operateur_id = null,
    bon_lavage_id = null,
    code_promo = null, reduction_promo = 0,
    statut = "EN_ATTENTE",
    type_prestation = null,
  } = data;

  const montant_total = montant_pack + montant_addons - reduction_promo;

  // Champs backward-compat obligatoires
  const row = {
    id: data.id || `lav-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    station_id,
    date,
    agent,
    type_vehicule,
    immatriculation,
    // Backward-compat : montant et montant_total
    montant: montant_total,
    montant_total,
    mode_paiement,
    // Champs pro enrichis
    pack_id,
    pack_nom,
    montant_pack,
    montant_addons,
    reduction_promo,
    code_promo,
    client_nom,
    client_tel,
    client_id,
    membre_fidelite_id,
    points_gagnes,
    baie_id,
    operateur_id,
    bon_lavage_id,
    statut,
    type_prestation: type_prestation || pack_nom || type_vehicule,
    prestation: type_prestation || pack_nom || type_vehicule,
    created_at: new Date().toISOString(),
  };

  const res = await saveOpRow("prestations_lavage", row);

  // Addons : enregistrer dans wash_addons
  if (addons.length > 0) {
    for (const addon of addons) {
      await saveOpRow("wash_addons", {
        commande_id: row.id,
        service_id: addon.service_id,
        service_nom: addon.service_nom,
        prix_unitaire: addon.prix_unitaire,
        station_id,
        created_at: row.created_at,
      });
    }
  }

  // Fidélité : créditer les points si membre identifié
  if (membre_fidelite_id && points_gagnes > 0) {
    try {
      const membre = await db.membres_fidelite.get(membre_fidelite_id);
      if (membre) {
        const nouveauSolde = (membre.points_solde || 0) + points_gagnes;
        const nouveauxCumules = (membre.points_cumules || 0) + points_gagnes;
        await db.membres_fidelite.update(membre_fidelite_id, {
          points_solde: nouveauSolde,
          points_cumules: nouveauxCumules,
        });
        await saveOpRow("transactions_fidelite", {
          membre_id: membre_fidelite_id,
          station_id,
          date_op: date,
          type: "CREDIT_LAVAGE",
          points: points_gagnes,
          montant_achat: montant_total,
          reference_id: row.id,
          created_at: row.created_at,
        });
      }
    } catch (_) { /* fidélité optionnelle, ne pas bloquer */ }
  }

  // Bon de lavage B2B : marquer comme utilisé
  if (bon_lavage_id) {
    try {
      await db.wash_bons.update(bon_lavage_id, {
        statut: "UTILISE",
        commande_id: row.id,
        date_utilisation: date,
      });
    } catch (_) { /* non bloquant */ }
  }

  return { ok: true, commande: res.row, pending: res.pending };
}

/** Changer le statut d'une commande (workflow) */
export async function updateStatutCommandeLavage(id, statut) {
  await db.prestations_lavage.update(id, { statut, updated_at: new Date().toISOString() });
  return { ok: true };
}

/** Lister les commandes du jour (alias de listPrestationsLavage + champs enrichis) */
export async function listCommandesLavage(stationId, date, operateurId) {
  return listPrestationsLavage(stationId, date, operateurId);
}

/** Promotions */
export async function listWashPromotions(stationId) {
  await ensureLocalSeed();
  let rows = await db.wash_promotions.toArray();
  if (stationId) rows = rows.filter((p) => !p.station_id || p.station_id === stationId);
  return rows;
}

export async function saveWashPromotion(promo) {
  const res = await saveOpRow("wash_promotions", promo);
  return { ok: true, promo: res.row, pending: res.pending };
}

export async function deleteWashPromotion(id) {
  return deleteMetierRow("wash_promotions", id);
}

/** Appliquer un code promo et retourner la réduction */
export async function applyCodePromo(stationId, codePromo, montantBase) {
  const today = new Date().toISOString().slice(0, 10);
  const promos = await listWashPromotions(stationId);
  const promo = promos.find(
    (p) =>
      p.actif &&
      p.code_promo?.toUpperCase() === codePromo?.toUpperCase() &&
      (!p.date_debut || p.date_debut <= today) &&
      (!p.date_fin || p.date_fin >= today)
  );
  if (!promo) return { ok: false, message: "Code promo invalide ou expiré" };
  const reduction =
    promo.type_reduction === "POURCENTAGE"
      ? Math.round((montantBase * (promo.valeur || 0)) / 100)
      : (promo.valeur || 0);
  return { ok: true, promo, reduction: Math.min(reduction, montantBase) };
}

/** Bons de lavage B2B */
export async function listWashBons(stationId) {
  await ensureLocalSeed();
  let rows = await db.wash_bons.toArray();
  if (stationId) rows = rows.filter((b) => !b.station_id || b.station_id === stationId);
  return rows.sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
}

export async function createWashBon(bon) {
  const id = bon.id || `wbon-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const numero = bon.numero_bon || `BL-${Date.now().toString().slice(-6)}`;
  const res = await saveOpRow("wash_bons", {
    ...bon,
    id,
    numero_bon: numero,
    statut: bon.statut || "ACTIF",
    created_at: bon.created_at || new Date().toISOString(),
  });
  return { ok: true, bon: res.row, pending: res.pending };
}

// ── ENTRETIEN & BAIE DE SERVICE RAPIDE (VAGUE 5) ──────────────────────────────

/** Catalogue des prestations d'entretien automobile */
export async function listServicesEntretien(stationId) {
  try {
    await ensureLocalSeed();
    let rows = await db.services_entretien.toArray().catch(() => []);
    if (!rows || rows.length === 0) {
      const ref = await getLocalRef();
      const source = (ref.services_entretien && ref.services_entretien.length > 0)
        ? ref.services_entretien
        : SEED_SERVICES_ENTRETIEN;
      const defaults = (source || []).map((s) => ({
        ...s,
        station_id: null,
      }));
      if (defaults.length > 0) {
        await db.services_entretien.bulkPut(defaults).catch(() => {});
        rows = defaults;
      }
    }
    let filtered = rows;
    if (stationId) {
      const matched = rows.filter((s) => !s.station_id || s.station_id === stationId);
      if (matched.length > 0) filtered = matched;
      else filtered = rows.filter((s) => !s.station_id);
    }
    const result = (filtered && filtered.length > 0 ? filtered : SEED_SERVICES_ENTRETIEN)
      .filter((s) => s.actif !== false)
      .sort((a, b) => (a.ordre || 0) - (b.ordre || 0));
    return result;
  } catch (err) {
    console.warn("listServicesEntretien fallback:", err);
    return SEED_SERVICES_ENTRETIEN.filter((s) => s.actif !== false);
  }
}

export async function saveServiceEntretien(srv) {
  const res = await saveOpRow("services_entretien", srv);
  return { ok: true, service: res.row, pending: res.pending };
}

export async function deleteServiceEntretien(id) {
  return deleteMetierRow("services_entretien", id);
}

/** Baies & ponts d'entretien */
export async function listBaiesEntretien(stationId) {
  try {
    await ensureLocalSeed();
    let rows = await db.baies_entretien.toArray().catch(() => []);
    if (!rows || rows.length === 0) {
      const ref = await getLocalRef();
      const source = (ref.baies_entretien && ref.baies_entretien.length > 0)
        ? ref.baies_entretien
        : (SEED_BAIES_ENTRETIEN || []).map((b) => ({
            id: `${stationId || "st"}-${b.code_baie.toLowerCase()}`,
            station_id: stationId || null,
            code_baie: b.code_baie,
            nom_baie: b.nom_baie,
            type: b.type,
            actif: b.actif,
          }));
      if (source.length > 0) {
        await db.baies_entretien.bulkPut(source).catch(() => {});
        rows = source;
      }
    }
    let filtered = rows;
    if (stationId) {
      const matched = rows.filter((b) => !b.station_id || b.station_id === stationId);
      if (matched.length > 0) filtered = matched;
      else filtered = rows;
    }
    const result = (filtered && filtered.length > 0 ? filtered : SEED_BAIES_ENTRETIEN).filter((b) => b.actif !== false);
    return result;
  } catch (err) {
    console.warn("listBaiesEntretien fallback:", err);
    return SEED_BAIES_ENTRETIEN.filter((b) => b.actif !== false);
  }
}

export async function saveBaieEntretien(bay) {
  const res = await saveOpRow("baies_entretien", bay);
  return { ok: true, baie: res.row, pending: res.pending };
}

export async function deleteBaieEntretien(id) {
  return deleteMetierRow("baies_entretien", id);
}

/** Prestations / Ordres de Réparation d'entretien */
export async function listPrestationsEntretien(stationId, date, operateurId) {
  await ensureLocalSeed();
  const sb = getSupabase();
  if (sb) {
    try {
      let query = sb
        .from("prestations_entretien")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(500);
      if (date) query = query.eq("date", date);
      const { data, error } = await query;
      if (!error && Array.isArray(data)) {
        for (const row of data) {
          const payload = row.payload || row;
          const fullRow = {
            ...payload,
            id: row.id,
            station_id: row.station_id || payload.station_id,
            date: row.date || payload.date,
            created_at: row.created_at || payload.created_at,
            maj_le: row.maj_le || payload.maj_le,
          };
          try { await db.prestations_entretien.put(fullRow); } catch {}
        }
      }
    } catch (e) {
      console.warn("Notice: sync cloud entretien", e);
    }
  }

  let rows = await db.prestations_entretien.toArray().catch(() => []);
  const stations = await stationsDuReferentiel();
  if (stationId) rows = rows.filter((p) => rowMatchesStation(p, stationId, stations));
  if (date) rows = rows.filter((p) => p.date === date);
  // Visibilité restreinte : un mécanicien ne voit que ses propres interventions
  if (operateurId) {
    rows = rows.filter(
      (p) =>
        p.technicien_id === operateurId ||
        p.operateur_id === operateurId ||
        p.user_id === operateurId
    );
  }
  return rows.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
}

/** Créer un Ordre de Réparation / Prestation d'entretien (avec pièces & lubrifiants) */
export async function createPrestationEntretien(data) {
  const {
    station_id,
    date = todayISO(),
    heure = new Date().toTimeString().slice(0, 5),
    immatriculation = "",
    marque_modele = "",
    kilometrage = null,
    type_vehicule = "BERLINE",
    client_nom = "",
    client_tel = "",
    client_pro_id = null,
    technicien = "Ousmane Sow",
    baie_id = null,
    services = [],
    produits = [],
    montant_services = 0,
    montant_produits = 0,
    reduction_promo = 0,
    code_promo = "",
    mode_paiement = "ESPECES",
    notes_diagnostic = "",
    statut = "EN_ATTENTE",
    points_gagnes = 0,
    membre_fidelite_id = null,
  } = data;

  const montant_total = Math.max(0, Number(montant_services) + Number(montant_produits) - Number(reduction_promo));
  const id = `ent-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const numero_or = `OR-${Date.now().toString().slice(-6)}`;

  const row = {
    id,
    numero_or,
    station_id,
    date,
    heure,
    immatriculation: (immatriculation || "").toUpperCase(),
    marque_modele,
    kilometrage: kilometrage ? Number(kilometrage) : null,
    type_vehicule,
    client_nom: client_nom || "Client Passage",
    client_tel,
    client_pro_id,
    technicien,
    baie_id,
    services,
    produits,
    montant_services: Number(montant_services),
    montant_produits: Number(montant_produits),
    reduction_promo: Number(reduction_promo),
    code_promo,
    montant_total,
    mode_paiement,
    notes_diagnostic,
    statut,
    points_gagnes,
    membre_fidelite_id,
    created_at: new Date().toISOString(),
  };

  const res = await saveOpRow("prestations_entretien", row);

  // Décrémenter le stock des produits et lubrifiants consommés si présents
  if (Array.isArray(produits) && produits.length > 0) {
    for (const item of produits) {
      if (item.code && item.quantite > 0) {
        try {
          const p = await db.produits_boutique.get(item.code);
          if (p && typeof p.stock === "number") {
            const nouveauStock = Math.max(0, p.stock - Number(item.quantite));
            await db.produits_boutique.update(item.code, { stock: nouveauStock });
          }
        } catch (_) { /* non bloquant */ }
      }
    }
  }

  // Crédit fidélité
  if (membre_fidelite_id && points_gagnes > 0) {
    try {
      const membre = await db.membres_fidelite.get(membre_fidelite_id);
      if (membre) {
        const nouveauSolde = (membre.points_solde || 0) + points_gagnes;
        const nouveauxCumules = (membre.points_cumules || 0) + points_gagnes;
        await db.membres_fidelite.update(membre_fidelite_id, {
          points_solde: nouveauSolde,
          points_cumules: nouveauxCumules,
        });
        await saveOpRow("transactions_fidelite", {
          membre_id: membre_fidelite_id,
          station_id,
          date_op: date,
          type: "CREDIT_ENTRETIEN",
          points: points_gagnes,
          montant_achat: montant_total,
          reference_id: row.id,
          created_at: row.created_at,
        });
      }
    } catch (_) { /* non bloquant */ }
  }

  return { ok: true, prestation: res.row, pending: res.pending };
}

export async function updateStatutPrestationEntretien(id, statut) {
  await db.prestations_entretien.update(id, { statut, updated_at: new Date().toISOString() });
  return { ok: true };
}

export async function deletePrestationEntretien(id) {
  return deleteMetierRow("prestations_entretien", id);
}

/** Obtenir tous les lubrifiants et consommables disponibles pour la baie d'entretien */
export async function listCatalogueLubrifiantsEtProduits(stationId) {
  await ensureLocalSeed();
  const boutique = await listProduitsBoutique(stationId);
  const ref = await getLocalRef();
  const lubs = (ref.lubrifiants || []).map((l) => ({
    code: l.code || l.id,
    designation: l.designation,
    prix_vente: l.prix_vente,
    categorie: "LUBRIFIANT",
    stock: 99,
  }));

  const map = new Map();
  for (const l of lubs) map.set(l.code, l);
  for (const b of boutique) {
    map.set(b.code, {
      code: b.code,
      designation: b.designation || b.nom,
      prix_vente: b.prix_vente || b.prix,
      categorie: b.categorie || "PRODUIT",
      stock: b.stock != null ? b.stock : 10,
    });
  }
  return Array.from(map.values());
}

export async function listProduitsBoutique(stationId) {
  await ensureLocalSeed();
  let rows = await db.produits_boutique.toArray();
  if (!rows || rows.length === 0) {
    const ref = await getLocalRef();
    const defaults = (ref.produits_boutique || []).map((p) => ({
      ...p,
      id: p.code,
      station_id: stationId || "st-hann",
      actif: true,
    }));
    await db.produits_boutique.bulkPut(defaults);
    rows = defaults;
  }
  if (stationId) rows = rows.filter((p) => !p.station_id || p.station_id === stationId);
  return rows;
}

export async function updateProduitBoutique(id, patch) {
  const existing = (await db.produits_boutique.get(id)) || {};
  const res = await saveOpRow("produits_boutique", { ...existing, ...patch, id });
  return { ok: true, produit: res.row, pending: res.pending };
}

export async function createVenteBoutique(v) {
  const res = await saveOpRow("ventes_boutique", v);
  const row = res.row;
  if (Array.isArray(row.lignes)) {
    for (const item of row.lignes) {
      const prodId = item.id || item.code;
      if (prodId) {
        const p = await db.produits_boutique.get(prodId);
        if (p) {
          const nouveauStock = Math.max(0, (n(p.stock) || 0) - (n(item.quantite) || 1));
          await db.produits_boutique.update(prodId, { stock: nouveauStock });
        }
      }
    }
  }
  return { ok: true, vente: row, pending: res.pending };
}

export async function listVentesBoutique(stationId, date, operateurId) {
  await ensureLocalSeed();
  const sb = getSupabase();
  if (sb) {
    try {
      let query = sb
        .from("ventes_boutique")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(500);
      if (date) query = query.eq("date", date);
      const { data, error } = await query;
      if (!error && Array.isArray(data)) {
        for (const row of data) {
          const payload = row.payload || row;
          const fullRow = {
            ...payload,
            id: row.id,
            station_id: row.station_id || payload.station_id,
            date: row.date || payload.date,
            created_at: row.created_at || payload.created_at,
            maj_le: row.maj_le || payload.maj_le,
          };
          try { await db.ventes_boutique.put(fullRow); } catch {}
        }
      }
    } catch (e) {
      console.warn("Notice: sync cloud boutique", e);
    }
  }

  let rows = await db.ventes_boutique.toArray();
  const stations = await stationsDuReferentiel();
  if (stationId) rows = rows.filter((v) => rowMatchesStation(v, stationId, stations));
  if (date) rows = rows.filter((v) => v.date === date);
  if (operateurId) {
    rows = rows.filter(
      (v) =>
        v.vendeur_id === operateurId ||
        v.operateur_id === operateurId ||
        v.user_id === operateurId
    );
  }
  return rows.sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
}

export async function deleteVenteBoutique(id) {
  await ensureLocalSeed();
  const v = await db.ventes_boutique.get(id);
  if (v && Array.isArray(v.lignes)) {
    // Restituer les stocks des articles annulés
    for (const item of v.lignes) {
      const prodId = item.id || item.code;
      if (prodId) {
        const p = await db.produits_boutique.get(prodId);
        if (p) {
          const newStock = (n(p.stock) || 0) + (n(item.quantite) || 1);
          await db.produits_boutique.update(prodId, { stock: newStock });
        }
      }
    }
  }
  await db.ventes_boutique.delete(id);
  return { ok: true };
}

// ── VAGUE 2 : Rapprochement Cuves & Jauges physiques (§2 & §37) ──
export async function listJaugesCuves(stationId, date) {
  await ensureLocalSeed();
  const sb = getSupabase();
  if (sb) {
    try {
      let query = sb
        .from("jauges_cuves_ops")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(500);
      if (date) query = query.eq("date", date);
      const { data, error } = await query;
      if (!error && Array.isArray(data)) {
        for (const row of data) {
          const payload = row.payload || row;
          const fullRow = {
            ...payload,
            id: row.id,
            station_id: row.station_id || payload.station_id,
            date: row.date || payload.date,
            created_at: row.created_at || payload.created_at,
            maj_le: row.maj_le || payload.maj_le,
          };
          try { await db.jauges_cuves.put(fullRow); } catch {}
        }
      }
    } catch (e) {
      console.warn("Notice: sync cloud jauges", e);
    }
  }

  let rows = await db.jauges_cuves.toArray();
  const stations = await stationsDuReferentiel();
  if (stationId) rows = rows.filter((j) => rowMatchesStation(j, stationId, stations));
  if (date) rows = rows.filter((j) => j.date === date);
  return rows.sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
}

export async function saveJaugeCuve(j) {
  const res = await saveOpRow("jauges_cuves", j);
  return { ok: true, jauge: res.row, pending: res.pending };
}

// ── Pistolets / Pompes dynamiques ──
export async function savePistolet(pist) {
  const ref = await getLocalRef();
  const station = (ref.stations || []).find((s) => s.id === pist.station_id || s.code === pist.station_code) || { id: pist.station_id || "st-hann", code: pist.station_code || "HANN" };
  const row = {
    id: pist.id || `${station.id}-${String(pist.code).toLowerCase()}`,
    station_id: station.id,
    station_code: station.code,
    code: String(pist.code).toLowerCase(),
    produit: pist.produit || "GASOIL",
    ordre: pist.ordre || ((ref.pistolets || []).length + 1),
    actif: pist.actif !== false,
  };
  const sb = getSupabase();
  if (sb) {
    try {
      await sb.from("pistolets").upsert(row, { onConflict: "station_id,code" });
    } catch {}
  }
  ref.pistolets = [...(ref.pistolets || []).filter((p) => !(p.station_id === row.station_id && p.code === row.code)), row];
  await setLocalRef(ref);
  return { ok: true, pistolet: row };
}

// ── VAGUE 3 : RAPPORTS DE DÉPOTAGE (PV DE DÉPOTAGE CARBURANT) ──

export async function saveRapportDepotage(r) {
  await ensureLocalSeed();

  const compartiments = Array.isArray(r.compartiments) && r.compartiments.length > 0 ? r.compartiments : null;

  let volumeBl = n(r.volume_bl) || 0;
  let jaugeAvantL = n(r.jauge_avant_litres || r.volume_avant_l) || 0;
  let jaugeApresL = n(r.jauge_apres_litres || r.volume_apres_l) || 0;
  let volDecharge = r.volume_decharge_reel != null ? n(r.volume_decharge_reel) : (jaugeApresL - jaugeAvantL);
  let ecartL = volDecharge - volumeBl;
  let totalManquantL = ecartL < 0 ? Math.abs(ecartL) : 0;
  let totalManquantFcfa = n(r.manquant_fcfa) || 0;

  if (compartiments) {
    volumeBl = compartiments.reduce((sum, c) => sum + (n(c.volume_bl) || 0), 0);
    volDecharge = compartiments.reduce((sum, c) => {
      const v = c.volume_decharge_cuve != null ? n(c.volume_decharge_cuve) : (n(c.jauge_cuve_apres_l) - n(c.jauge_cuve_avant_l));
      return sum + v;
    }, 0);
    ecartL = volDecharge - volumeBl;
    totalManquantL = compartiments.reduce((sum, c) => {
      const recu = c.volume_decharge_cuve != null ? n(c.volume_decharge_cuve) : (n(c.jauge_cuve_apres_l) - n(c.jauge_cuve_avant_l));
      const diff = recu - (n(c.volume_bl) || 0);
      return sum + (diff < 0 ? Math.abs(diff) : 0);
    }, 0);
    totalManquantFcfa = compartiments.reduce((sum, c) => sum + (n(c.valeur_manquant_fcfa) || 0), 0);
  }

  const ecartPct = volumeBl > 0 ? (ecartL / volumeBl) * 100 : 0;
  const conformite = Math.abs(ecartPct) <= 0.20; // Seuil standard tolérance dépotage citerne : ±0.20%

  const row = {
    ...r,
    id: r.id || uuid(),
    date: r.date || todayISO(),
    volume_bl: volumeBl,
    jauge_avant_litres: jaugeAvantL,
    jauge_apres_litres: jaugeApresL,
    volume_decharge_reel: volDecharge,
    ecart_litres: ecartL,
    ecart_pourcentage: Number(ecartPct.toFixed(2)),
    manquant_litres: totalManquantL,
    manquant_fcfa: totalManquantFcfa,
    conformite_ecart: conformite,
    statut: r.statut || (conformite ? "CONFORME" : ecartL < 0 ? "LITIGE" : "BONI"),
    compartiments: compartiments || [],
    created_at: r.created_at || new Date().toISOString(),
  };

  const res = await saveMetierRow("rapports_depotage", row);

  // Synchronisation des livraisons et des jauges par compartiment ou global
  if (row.cuve_id && jaugeApresL > 0) {
    try {
      await saveJaugeCuve({
        station_id: row.station_id,
        cuve_id: row.cuve_id,
        cuve_nom: row.cuve_nom,
        date: row.date,
        produit: row.produit,
        hauteur_cm: n(row.jauge_apres_cm || row.hauteur_apres_cm),
        volume_physique: jaugeApresL,
        stock_theorique: jaugeAvantL + volumeBl,
        ecart_litres: ecartL,
        operateur: row.responsable_reception || "Responsable Dépotage",
      });
    } catch (err) {
      console.warn("Notice: Sync jauge cuve principale", err);
    }
  }

  if (compartiments) {
    for (const c of compartiments) {
      const compBl = n(c.volume_bl) || 0;
      const compRecu = c.volume_decharge_cuve != null ? n(c.volume_decharge_cuve) : (n(c.jauge_cuve_apres_l) - n(c.jauge_cuve_avant_l));
      const compDiff = compRecu - compBl;
      const compManquant = compDiff < 0 ? Math.abs(compDiff) : 0;

      try {
        await saveLivraison({
          station_id: row.station_id,
          date_livraison: row.date,
          date: row.date,
          numero_bl: c.numero_bl || row.numero_bl || `BL-COMP-${c.numero_compartiment || "1"}`,
          produit: c.produit || row.produit,
          volume_l: compBl,
          fournisseur: row.fournisseur,
          chauffeur: row.nom_chauffeur,
          camion: row.immatriculation_camion,
          manquant_l: compManquant,
        });
      } catch (err) {
        console.warn("Notice: Sync livraison compartiment", err);
      }

      // Jauge après pour chaque cuve réceptrice
      if (n(c.jauge_cuve_apres_l) > 0) {
        try {
          await saveJaugeCuve({
            station_id: row.station_id,
            cuve_id: c.cuve_station_id,
            date: row.date,
            produit: c.produit,
            hauteur_cm: n(c.jauge_cuve_apres_cm),
            volume_physique: n(c.jauge_cuve_apres_l),
            stock_theorique: (n(c.jauge_cuve_avant_l) || 0) + compBl,
            ecart_litres: compDiff,
            operateur: row.responsable_reception || "Responsable Dépotage",
          });
        } catch (err) {
          console.warn("Notice: Sync jauge compartiment", err);
        }
      }
    }
  } else {
    // Mode classique mono-produit
    try {
      await saveLivraison({
        station_id: row.station_id,
        date_livraison: row.date,
        date: row.date,
        numero_bl: row.numero_bl,
        produit: row.produit,
        volume_l: row.volume_bl,
        fournisseur: row.fournisseur,
        chauffeur: row.nom_chauffeur,
        camion: row.immatriculation_camion,
        manquant_l: ecartL < 0 ? Math.abs(ecartL) : 0,
      });
    } catch (err) {
      console.warn("Notice: Sync livraison standard dépotage", err);
    }

    if (jaugeApresL > 0) {
      try {
        await saveJaugeCuve({
          station_id: row.station_id,
          date: row.date,
          produit: row.produit,
          hauteur_cm: n(row.jauge_apres_cm || row.hauteur_apres_cm),
          volume_physique: jaugeApresL,
          stock_theorique: jaugeAvantL + volumeBl,
          ecart_litres: ecartL,
          operateur: row.responsable_reception || "Responsable Dépotage",
        });
      } catch (err) {
        console.warn("Notice: Sync jauge après dépotage", err);
      }
    }
  }

  return { ok: true, rapport: res.row, pending: res.pending };
}

export async function listRapportsDepotage(stationId, date) {
  await ensureLocalSeed();
  let rows = await listMetier("rapports_depotage", stationId);
  if (date) rows = rows.filter((r) => r.date === date);
  return rows.sort((a, b) => (b.created_at || b.date || "").localeCompare(a.created_at || a.date || ""));
}

export async function getRapportDepotage(id) {
  await ensureLocalSeed();
  return db.rapports_depotage.get(id);
}

// ── VAGUE 3 : PROGRAMME DE FIDÉLISATION CLIENTS ──

function computePalierFidelite(pointsCumules) {
  const pts = n(pointsCumules) || 0;
  if (pts >= 4000) return "Platine";
  if (pts >= 1500) return "Gold";
  if (pts >= 500) return "Silver";
  return "Bronze";
}

export function calculerPointsFidelite(typeOperation, montantOuLitres) {
  const val = n(montantOuLitres) || 0;
  switch (typeOperation) {
    case "CARBURANT_LITRES":
      return Math.round(val); // 1 L = 1 point
    case "CARBURANT_MONTANT":
      return Math.floor(val / 100); // 10 pts pour 1000 FCFA
    case "LAVAGE":
      return Math.floor((val / 1000) * 15); // 15 pts pour 1000 FCFA
    case "BOUTIQUE":
    default:
      return Math.floor((val / 1000) * 10); // 10 pts pour 1000 FCFA
  }
}

export async function listMembresFidelite(stationId, search) {
  await ensureLocalSeed();
  let rows = await db.membres_fidelite.toArray();
  if (stationId) {
    rows = rows.filter((m) => !m.station_id || m.station_id === stationId);
  }
  if (search && search.trim()) {
    const q = search.trim().toLowerCase();
    rows = rows.filter((m) =>
      (m.nom && m.nom.toLowerCase().includes(q)) ||
      (m.telephone && m.telephone.toLowerCase().includes(q)) ||
      (m.numero_carte && m.numero_carte.toLowerCase().includes(q))
    );
  }
  return rows.sort((a, b) => (a.nom || "").localeCompare(b.nom || ""));
}

export async function getMembreFidelite(queryOrQr) {
  await ensureLocalSeed();
  if (!queryOrQr) return null;
  let q = String(queryOrQr).trim();

  // Si c'est un format QR spécial comme STARFID:<id> ou URL ?client=<id> ou /espace-fidelite/<id>
  if (q.startsWith("STARFID:")) {
    q = q.replace("STARFID:", "").trim();
  } else if (q.includes("client=")) {
    try {
      const url = new URL(q, "http://localhost");
      q = url.searchParams.get("client") || q;
    } catch {}
  } else if (q.includes("/espace-fidelite/")) {
    const parts = q.split("/espace-fidelite/");
    if (parts[1]) q = parts[1].split("?")[0].trim();
  }

  const qLower = q.toLowerCase();
  const qPhone = q.replace(/[^0-9]/g, "");

  const direct = await db.membres_fidelite.get(q);
  if (direct) return direct;

  const all = await db.membres_fidelite.toArray();
  return (
    all.find((m) => {
      if (m.id === q) return true;
      if (m.numero_carte && m.numero_carte.toLowerCase() === qLower) return true;
      if (qPhone && m.telephone && m.telephone.replace(/[^0-9]/g, "") === qPhone) return true;
      if (m.immatriculation && m.immatriculation.replace(/[^A-Za-z0-9]/g, "").toLowerCase() === q.replace(/[^A-Za-z0-9]/g, "").toLowerCase()) return true;
      if (m.nom && m.nom.toLowerCase() === qLower) return true;
      return false;
    }) || null
  );
}

export async function saveMembreFidelite(m) {
  await ensureLocalSeed();
  const solde = n(m.points_solde) || 0;
  const cumules = m.points_cumules != null ? n(m.points_cumules) : solde;
  const palier = m.statut_palier || computePalierFidelite(cumules);

  // Numéro de carte automatique si absent
  let numCarte = m.numero_carte;
  if (!numCarte || !numCarte.trim()) {
    const annee = new Date().getFullYear();
    const rand = Math.floor(1000 + Math.random() * 9000);
    numCarte = `FID-${annee}-${rand}`;
  }

  const nom = (m.nom || m.nom_complet || "").trim();
  const row = {
    ...m,
    id: m.id || uuid(),
    numero_carte: numCarte.trim(),
    nom,
    nom_complet: nom,
    telephone: (m.telephone || "").trim(),
    immatriculation: (m.immatriculation || "").trim().toUpperCase(),
    carburant_prefere: m.carburant_prefere || "GASOIL",
    points_solde: solde,
    points_cumules: cumules,
    points_derniere_transaction: m.points_derniere_transaction || 0,
    statut_palier: palier,
    actif: m.actif !== false,
    date_adhesion: m.date_adhesion || todayISO(),
    created_at: m.created_at || new Date().toISOString(),
  };

  const res = await saveMetierRow("membres_fidelite", row);
  return { ok: true, membre: res.row, pending: res.pending };
}

export async function crediterPointsFidelite({
  membre_id,
  station_id,
  type_operation,
  montant,
  points,
  mode_paiement,
  reference_piece,
  notes,
  created_by,
}) {
  await ensureLocalSeed();
  const m = await db.membres_fidelite.get(membre_id);
  if (!m) return { ok: false, error: "Adhérent introuvable" };

  const pts = points != null ? n(points) : calculerPointsFidelite(type_operation || "BOUTIQUE", montant);
  if (pts <= 0) return { ok: false, error: "Nombre de points invalide (doit être > 0)" };

  const nouveauSolde = (n(m.points_solde) || 0) + pts;
  const nouveauxCumules = (n(m.points_cumules) || (n(m.points_solde) || 0)) + pts;
  const nouveauPalier = computePalierFidelite(nouveauxCumules);

  const tx = {
    id: uuid(),
    membre_id: m.id,
    station_id: station_id || m.station_id,
    type_operation: type_operation || "CARBURANT",
    sens: "CREDIT",
    points: pts,
    solde_apres: nouveauSolde,
    montant: n(montant) || null,
    mode_paiement: mode_paiement || "ESPECES",
    reference_piece: reference_piece || "",
    notes: notes || "",
    created_by: created_by || "Guichet",
    created_at: new Date().toISOString(),
  };

  await saveMetierRow("transactions_fidelite", tx);

  const updatedMembre = {
    ...m,
    points_solde: nouveauSolde,
    points_cumules: nouveauxCumules,
    points_derniere_transaction: pts,
    statut_palier: nouveauPalier,
    date_derniere_visite: todayISO(),
  };

  await saveMetierRow("membres_fidelite", updatedMembre);

  return { ok: true, membre: updatedMembre, transaction: tx, points_ajoutes: pts, nouveau_solde: nouveauSolde };
}

export async function utiliserPointsFidelite({ membre_id, recompense_id, station_id, points_deduits, notes, created_by }) {
  await ensureLocalSeed();
  const m = await db.membres_fidelite.get(membre_id);
  if (!m) return { ok: false, error: "Adhérent introuvable" };

  let pts = n(points_deduits) || 0;
  let recTitre = "";
  if (recompense_id) {
    const rec = await db.recompenses_fidelite.get(recompense_id);
    if (rec) {
      pts = pts || n(rec.points_requis);
      recTitre = rec.titre;
    }
  }

  if (pts <= 0) return { ok: false, error: "Nombre de points à débiter invalide" };
  const soldeActuel = n(m.points_solde) || 0;
  if (soldeActuel < pts) {
    return { ok: false, error: `Solde insuffisant (${soldeActuel} pts disponibles, ${pts} pts requis)` };
  }

  const nouveauSolde = soldeActuel - pts;

  const tx = {
    id: uuid(),
    membre_id: m.id,
    station_id: station_id || m.station_id,
    type_operation: "RECOMPENSE",
    sens: "DEBIT",
    points: -pts,
    solde_apres: nouveauSolde,
    reference_piece: recTitre || notes || "Échange Récompense",
    notes: notes || (recTitre ? `Récompense : ${recTitre}` : "Débit points"),
    created_by: created_by || "Guichet",
    created_at: new Date().toISOString(),
  };

  await saveMetierRow("transactions_fidelite", tx);

  const updatedMembre = {
    ...m,
    points_solde: nouveauSolde,
    date_derniere_visite: todayISO(),
  };

  await saveMetierRow("membres_fidelite", updatedMembre);

  return { ok: true, membre: updatedMembre, transaction: tx, points_deduits: pts, nouveau_solde: nouveauSolde };
}

export async function listTransactionsFidelite(membreId, stationId) {
  await ensureLocalSeed();
  let rows = await db.transactions_fidelite.toArray();
  if (membreId) rows = rows.filter((t) => t.membre_id === membreId);
  if (stationId) rows = rows.filter((t) => !t.station_id || t.station_id === stationId);
  return rows.sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
}

export async function listRecompensesFidelite() {
  await ensureLocalSeed();
  let rows = await db.recompenses_fidelite.toArray();
  return rows.sort((a, b) => (n(a.points_requis) || 0) - (n(b.points_requis) || 0));
}

export async function listFactures(filtres = {}) {
  await ensureLocalSeed();
  let rows = await db.factures.toArray();
  if (filtres.client_code) {
    rows = rows.filter((f) => f.client_code === filtres.client_code);
  }
  if (filtres.station_id) {
    rows = rows.filter((f) => !f.station_id || f.station_id === filtres.station_id);
  }
  if (filtres.statut) {
    rows = rows.filter((f) => f.statut === filtres.statut);
  }
  return rows.sort((a, b) => (b.date_emission || "").localeCompare(a.date_emission || ""));
}

export async function nextSequenceFacture(stationCode = "HANN", dateISO = todayISO()) {
  await ensureLocalSeed();
  const rows = await db.factures.toArray();
  const annee = dateISO.slice(0, 4);
  const mois = dateISO.slice(5, 7);
  const prefix = `FAC-${annee}-${mois}`;
  const facsDuMois = rows.filter((f) => (f.numero_facture || "").startsWith(prefix));
  return facsDuMois.length + 1;
}

export async function saveFacture(facture) {
  await ensureLocalSeed();
  const fac = {
    ...facture,
    id: facture.id || uuid(),
    statut: facture.statut || "EMISE",
    created_at: facture.created_at || new Date().toISOString(),
  };

  await db.factures.put(fac);
  return fac;
}

export async function marquerFactureReglee(factureId) {
  await ensureLocalSeed();
  const fac = await db.factures.get(factureId);
  if (!fac) return { error: "Facture introuvable" };
  const updated = {
    ...fac,
    statut: "REGLEE",
    date_reglement: todayISO(),
    maj_le: new Date().toISOString(),
  };
  await db.factures.put(updated);
  return { ok: true, facture: updated };
}

// ─────────────────────────────────────────────────────────────────────────────
// GESTION DES QUARTS ET ÉQUIPES
// ─────────────────────────────────────────────────────────────────────────────

export async function listQuartConfigs(stationId = null) {
  await ensureLocalSeed();
  let rows = await db.quart_configs.toArray();
  if (stationId) {
    rows = rows.filter((q) => !q.station_id || q.station_id === stationId);
  }
  return rows.filter((q) => q.actif !== false);
}

export async function saveQuartConfig(config) {
  await ensureLocalSeed();
  const quart = {
    ...config,
    id: config.id || uuid(),
    created_at: config.created_at || new Date().toISOString(),
    maj_le: new Date().toISOString(),
  };
  await db.quart_configs.put(quart);
  
  // Synchro cloud si configuré
  const sb = getSupabase();
  if (sb) {
    try {
      await sb.from("quart_configs").upsert(quart);
    } catch (e) {
      console.warn("Synchro cloud quart config:", e);
    }
  }
  
  return quart;
}

export async function updatePompisteQuart(pompisteId, quartId, pistolets = []) {
  await ensureLocalSeed();
  const pompiste = await db.pompistes.get(pompisteId);
  if (!pompiste) return { error: "Pompiste introuvable" };
  
  const updated = {
    ...pompiste,
    quart_id: quartId || null,
    pistolets: pistolets,
    date_affectation: quartId ? todayISO() : null,
    maj_le: new Date().toISOString(),
  };
  
  await db.pompistes.put(updated);
  
  // Synchro cloud
  const sb = getSupabase();
  if (sb) {
    try {
      await sb.from("pompistes").upsert({
        id: pompiste.id,
        quart_id: quartId || null,
        pistolets: pistolets,
      });
    } catch (e) {
      console.warn("Synchro cloud pompiste quart:", e);
    }
  }
  
  return { ok: true, pompiste: updated };
}

// ─────────────────────────────────────────────────────────────────────────────
// GESTION DES COLLABORATEURS ET CRÉATION AUTOMATIQUE DE COMPTE PAR PROFIL
// ─────────────────────────────────────────────────────────────────────────────

export async function creerCollaborateur({ nom_complet, role = "pompiste", station_id = null, telephone = "", email = "", password = "", quart_config = null }) {
  await ensureLocalSeed();
  if (!nom_complet || !nom_complet.trim()) {
    return { ok: false, error: "Le nom complet est obligatoire" };
  }

  // Génération automatique d'un email si non fourni
  const cleanNom = nom_complet.trim().toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, ".");

  const generatedEmail = email && email.trim() ? email.trim().toLowerCase() : `${cleanNom}@starenergy.sn`;
  const generatedPassword = password && password.trim() ? password.trim() : "Star2026!";
  let userId = `u-${role}-${Date.now().toString(36)}`;

  // 1. Si Supabase Cloud est configuré, créer le compte réel dans Supabase Auth
  if (isCloudConfigured()) {
    try {
      const anonClient = createClient(
        import.meta.env.VITE_SUPABASE_URL,
        import.meta.env.VITE_SUPABASE_ANON_KEY,
        { auth: { persistSession: false, autoRefreshToken: false } }
      );

      const { data: authData, error: authErr } = await anonClient.auth.signUp({
        email: generatedEmail,
        password: generatedPassword,
        options: {
          data: {
            nom_complet: nom_complet.trim(),
            role: role || "pompiste",
            station_id: station_id || null,
            telephone: telephone ? telephone.trim() : "",
          },
        },
      });

      if (authErr) {
        console.warn("Erreur signUp Supabase:", authErr.message);
        if (authErr.message?.toLowerCase().includes("already registered")) {
          return { ok: false, error: "Un compte avec cette adresse email existe déjà." };
        }
      } else if (authData?.user?.id) {
        userId = authData.user.id;
      }
    } catch (err) {
      console.warn("Exception auth.signUp:", err);
    }
  }

  const newUser = {
    id: userId,
    email: generatedEmail,
    password: generatedPassword,
    nom_complet: nom_complet.trim(),
    role: role || "pompiste",
    station_id: station_id || null,
    telephone: telephone ? telephone.trim() : "",
    actif: true,
    created_at: new Date().toISOString(),
    quart_config: quart_config,
  };

  // 2. Sauvegarde dans Dexie users
  await db.users.put(newUser);

  // 3. Si le rôle est pompiste, l'ajouter également à la table pompistes pour les descentes
  if (role === "pompiste") {
    try {
      const pompisteData = {
        id: `pomp-${userId}`,
        nom: nom_complet.trim(),
        station_id: station_id || "",
        actif: true,
        user_id: userId,
        quarts: quart_config?.quarts || [],
        pistolets: quart_config?.pistolets || [],
        date_affectation: quart_config?.date_affectation || todayISO(),
      };
      await db.pompistes.put(pompisteData);
    } catch {}
  }

  // 4. Mettre à jour Supabase profils et pompistes avec le vrai identifiant
  const sb = getSupabase();
  if (sb && userId) {
    try {
      await sb.from("profils").upsert({
        id: userId,
        nom_complet: nom_complet.trim(),
        role: role,
        station_id: station_id || null,
        telephone: telephone ? telephone.trim() : "",
        actif: true,
      });

      if (role === "pompiste") {
        await sb.from("pompistes").upsert({
          id: `pomp-${userId}`,
          nom: nom_complet.trim(),
          station_id: station_id || "",
          actif: true,
          quarts: quart_config?.quarts || [],
          pistolets: quart_config?.pistolets || [],
        });
      }
    } catch (e) {
      console.warn("Synchro cloud profil:", e);
    }
  }

  return {
    ok: true,
    user: newUser,
    identifiants: {
      email: generatedEmail,
      password: generatedPassword,
      role: role,
      nom: nom_complet.trim(),
    },
  };
}

export async function listCollaborateurs(stationId = null) {
  await ensureLocalSeed();

  // Si cloud actif, rafraîchir depuis Supabase profils
  const sb = getSupabase();
  if (sb) {
    try {
      const { data: cloudProfils } = await sb.from("profils").select("*, stations(code, nom)");
      if (cloudProfils && cloudProfils.length > 0) {
        for (const p of cloudProfils) {
          await db.users.put({
            id: p.id,
            email: p.email || p.telephone || `${(p.nom_complet || "user").toLowerCase().replace(/[^a-z0-9]/g, ".")}@starenergy.sn`,
            nom_complet: p.nom_complet || "Utilisateur",
            role: p.role || "pompiste",
            station_id: p.station_id || null,
            station_nom: p.stations?.nom,
            station_code: p.stations?.code,
            telephone: p.telephone || "",
            actif: p.actif !== false,
          });
        }
      }
    } catch (e) {
      console.warn("Erreur lecture cloud profils:", e);
    }
  }

  let localUsers = await db.users.toArray().catch(() => []);
  if (localUsers.length === 0) {
    localUsers = [...DEMO_USERS];
  }
  if (stationId) {
    localUsers = localUsers.filter((u) => !u.station_id || u.station_id === stationId);
  }
  return localUsers;
}

export async function deleteCollaborateur(userId) {
  await ensureLocalSeed();
  await db.users.delete(userId);
  try {
    const p = await db.pompistes.toArray();
    const toDel = p.find((x) => x.user_id === userId);
    if (toDel) await db.pompistes.delete(toDel.id);
  } catch {}

  const sb = getSupabase();
  if (sb) {
    try {
      await sb.from("profils").delete().eq("id", userId);
      await sb.from("pompistes").delete().eq("user_id", userId);
    } catch (e) {
      console.warn("Suppression cloud profil:", e);
    }
  }
  return { ok: true };
}

export async function toggleCollaborateurActif(userId) {
  await ensureLocalSeed();
  const u = await db.users.get(userId);
  if (!u) return { ok: false, error: "Utilisateur non trouvé" };
  const nextActif = u.actif === false ? true : false;
  await db.users.update(userId, { actif: nextActif });
  try {
    const p = await db.pompistes.toArray();
    const pomp = p.find((x) => x.user_id === userId);
    if (pomp) await db.pompistes.update(pomp.id, { actif: nextActif });
  } catch {}
  const sb = getSupabase();
  if (sb) {
    try {
      await sb.from("profils").update({ actif: nextActif }).eq("id", userId);
    } catch {}
  }
  return { ok: true, actif: nextActif };
}

export async function resetCollaborateurPassword(userId, newPassword = null) {
  await ensureLocalSeed();
  const u = await db.users.get(userId);
  if (!u) return { ok: false, error: "Utilisateur non trouvé" };
  const pwd = newPassword || `Star${Math.floor(1000 + Math.random() * 9000)}!`;
  await db.users.update(userId, { password: pwd });
  return { ok: true, password: pwd };
}

// ── Remboursements d'écarts opérateurs (Pompistes, Laveurs, Caissiers) ──
export async function saveRemboursementEcart(r) {
  const row = {
    ...r,
    id: r.id || uuid(),
    montant: Number(r.montant) || 0,
    created_at: r.created_at || new Date().toISOString(),
    maj_le: new Date().toISOString(),
  };

  // 1. Sauvegarder localement dans Dexie
  await db.remboursements_ecarts.put(row);

  // 2. Sync cloud Supabase avec les bonnes colonnes
  const sb = getSupabase();
  if (sb) {
    try {
      const cloudRow = {
        id: row.id,
        station_id: row.station_id,
        date: row.date,
        operateur_id: row.operateur_id || null,
        operateur_nom: row.operateur_nom,
        role_operateur: row.role_operateur || "pompiste",
        activite: row.activite || "CARBURANT",
        montant: row.montant,
        mode_paiement: row.mode_paiement || "ESPECES",
        motif: row.motif || null,
        reference: row.reference || null,
        payload: row,
        created_at: row.created_at,
        maj_le: row.maj_le,
      };
      const { error } = await sb.from("remboursements_ecarts").upsert(cloudRow);
      if (error) throw new Error(error.message);
    } catch (e) {
      console.warn("Sync cloud remboursements_ecarts échoué, mis en queue:", e.message);
      await db.queue.add({
        op: "upsert_remboursements_ecarts",
        payload: row,
        created_at: Date.now(),
        error: String(e.message || e),
      });
      return { ok: true, pending: true, row };
    }
  }

  return { ok: true, remboursement: row };
}

export async function listRemboursementsEcarts(stationId = null, date = null, operateurId = null) {
  await ensureLocalSeed();
  let rows = [];
  try {
    rows = await db.remboursements_ecarts.toArray();
  } catch (e) {
    console.warn("Erreur lecture remboursements_ecarts:", e);
    return [];
  }
  const stations = await stationsDuReferentiel();
  if (stationId) rows = rows.filter((r) => rowMatchesStation(r, stationId, stations));
  if (date) rows = rows.filter((r) => r.date === date);
  if (operateurId) {
    rows = rows.filter(
      (r) =>
        r.operateur_id === operateurId ||
        r.operateur_nom === operateurId ||
        (r.operateur_nom && r.operateur_nom.toLowerCase() === String(operateurId).toLowerCase())
    );
  }
  return rows.sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
}

export async function deleteRemboursementEcart(id) {
  return deleteMetierRow("remboursements_ecarts", id);
}





