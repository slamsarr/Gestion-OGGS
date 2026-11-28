import { useState } from "react";
import { n, F } from "../lib/calcul";
import { updateProgrammeBons } from "../lib/api";
import { envoyerNotificationPlateforme, NOTIF_TYPES } from "../lib/notifications-plateforme";
import { ouvrirWhatsApp, messageAjustementQuota } from "../lib/notifications-client";

function uuid() {
  return "tr-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7);
}

const TYPES_VEHICULE = ["Camion", "Camionnette", "Voiture", "Bus", "Moto", "Engin TP", "Autre"];

export default function GestionFlotteProgrammeModal({ programme, onClose, onDone, stationNom = "Station STAR ENERGY" }) {
  const prog = programme || {};
  const modeGlobal = (prog.mode_gestion || "").toLowerCase().includes("global");
  const volumeAutoriseProg = n(prog.volume_autorise ?? prog.volume_autorise_l ?? prog.volume_total_accorde ?? 0);

  const [transporteurs, setTransporteurs] = useState(
    Array.isArray(prog.transporteurs) ? prog.transporteurs.map((t) => ({
      ...t,
      id: t.id || uuid(),
      volume_autorise: n(t.volume_autorise ?? t.volume_alloue_l ?? 0),
      volume_consomme: n(t.volume_consomme ?? t.volume_consomme_l ?? 0),
      actif: t.actif !== false,
    })) : []
  );
  const [ajout, setAjout] = useState(false);
  const [formAjout, setFormAjout] = useState({ nom_prenom: "", telephone: "", immatriculation: "", type_vehicule: "Camion", volume_autorise: "", commentaire: "" });
  const [editId, setEditId] = useState(null);
  const [editQuota, setEditQuota] = useState("");
  const [loading, setLoading] = useState(false);
  const [erreur, setErreur] = useState("");
  const [succes, setSucces] = useState("");

  // Somme des quotas assignés
  const totalQuotasAssignes = modeGlobal ? 0 : transporteurs.filter((t) => t.actif !== false).reduce((s, t) => s + n(t.volume_autorise), 0);
  const quotaDisponible = modeGlobal ? volumeAutoriseProg : Math.max(0, volumeAutoriseProg - totalQuotasAssignes);

  function setFormA(k, v) { setFormAjout((f) => ({ ...f, [k]: v })); }

  async function handleAjouter() {
    setErreur("");
    if (!formAjout.immatriculation.trim()) { setErreur("Immatriculation requise."); return; }
    if (!modeGlobal) {
      const vol = n(formAjout.volume_autorise);
      if (vol <= 0) { setErreur("Volume autorisé requis (mode plafonds individuels)."); return; }
      if (vol > quotaDisponible) { setErreur(`Volume autorisé (${F(vol)} L) dépasse le quota disponible (${F(quotaDisponible)} L).`); return; }
    }
    const nouveau = {
      id: uuid(),
      nom_prenom: formAjout.nom_prenom || formAjout.immatriculation,
      telephone: formAjout.telephone,
      immatriculation: formAjout.immatriculation.toUpperCase(),
      type_vehicule: formAjout.type_vehicule,
      volume_autorise: modeGlobal ? 0 : n(formAjout.volume_autorise),
      volume_alloue_l: modeGlobal ? 0 : n(formAjout.volume_autorise),
      volume_consomme: 0,
      volume_consomme_l: 0,
      volume_restant: modeGlobal ? 0 : n(formAjout.volume_autorise),
      volume_restant_l: modeGlobal ? 0 : n(formAjout.volume_autorise),
      commentaire: formAjout.commentaire,
      actif: true,
      date_ajout: new Date().toISOString(),
    };
    const updated = [...transporteurs, nouveau];
    setTransporteurs(updated);
    setAjout(false);
    setFormAjout({ nom_prenom: "", telephone: "", immatriculation: "", type_vehicule: "Camion", volume_autorise: "", commentaire: "" });
    setSucces(`Véhicule ${nouveau.immatriculation} ajouté.`);
    setTimeout(() => setSucces(""), 3000);
  }

  async function handleSaveQuota(id) {
    const vol = n(editQuota);
    if (!modeGlobal) {
      const trans = transporteurs.find((t) => t.id === id);
      const ancienQuota = n(trans?.volume_autorise || 0);
      const delta = vol - ancienQuota;
      if (delta > quotaDisponible + ancienQuota - ancienQuota) {
        const disponibleAvecRetour = quotaDisponible + ancienQuota;
        if (vol > disponibleAvecRetour) { setErreur(`Quota demandé dépasse le disponible (${F(disponibleAvecRetour)} L).`); return; }
      }
    }
    setTransporteurs((prev) => prev.map((t) => {
      if (t.id !== id) return t;
      const ancienQuota = n(t.volume_autorise);
      const conso = n(t.volume_consomme);
      const restant = Math.max(0, vol - conso);
      // Notification WA si client a un téléphone
      const tel = prog.client_telephone || "";
      if (tel && vol !== ancienQuota) {
        const msg = messageAjustementQuota({
          clientNom: prog.client_nom || "Client",
          programmeNumero: prog.numero_programme || "—",
          transporteurNom: t.nom_prenom || t.immatriculation,
          immatriculation: t.immatriculation,
          ancienQuota,
          nouveauQuota: vol,
          stationNom,
        });
        ouvrirWhatsApp(tel, msg);
      }
      return { ...t, volume_autorise: vol, volume_alloue_l: vol, volume_restant: restant, volume_restant_l: restant };
    }));
    setEditId(null);
    setEditQuota("");
  }

  function toggleActif(id) {
    setTransporteurs((prev) => prev.map((t) => t.id === id ? { ...t, actif: !t.actif } : t));
  }

  function handleSupprimer(id) {
    const t = transporteurs.find((x) => x.id === id);
    if (n(t?.volume_consomme) > 0) { setErreur("Impossible de supprimer un véhicule ayant déjà consommé."); return; }
    if (!window.confirm(`Supprimer le véhicule ${t?.immatriculation} ?`)) return;
    setTransporteurs((prev) => prev.filter((x) => x.id !== id));
  }

  async function handleSauvegarder() {
    setLoading(true);
    setErreur("");
    try {
      await updateProgrammeBons(prog.id, { transporteurs });
      envoyerNotificationPlateforme({
        titre: "Flotte mise à jour",
        message: `Programme ${prog.numero_programme} — ${transporteurs.length} véhicule(s)`,
        type: NOTIF_TYPES.SUCCES,
        programme_id: prog.id,
        icone: "🚗",
      });
      onDone && onDone({ transporteurs });
      onClose();
    } catch (e) {
      setErreur("Erreur lors de la sauvegarde : " + (e?.message || String(e)));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl flex flex-col max-h-[90vh] overflow-hidden">
        {/* Header */}
        <div className="bg-gradient-to-r from-emerald-700 to-emerald-500 text-white px-6 py-4 flex items-center justify-between flex-shrink-0">
          <div>
            <div className="font-bold text-lg">🚗 Gestion Flotte</div>
            <div className="text-emerald-100 text-xs mt-0.5">
              Programme {prog.numero_programme || "—"} · {modeGlobal ? "Mode global" : `Quotas individuels · Disponible : ${F(quotaDisponible)} L`}
            </div>
          </div>
          <button onClick={onClose} className="text-white/70 hover:text-white text-2xl leading-none">×</button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-4">
          {erreur && <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-3 text-sm">{erreur}</div>}
          {succes && <div className="bg-green-50 border border-green-200 text-green-800 rounded-xl p-3 text-sm">✅ {succes}</div>}

          {/* Résumé quotas */}
          {!modeGlobal && (
            <div className="bg-blue-50 rounded-xl p-3 text-sm flex gap-4 flex-wrap">
              <span>📊 Volume total : <strong>{F(volumeAutoriseProg)} L</strong></span>
              <span>✅ Assigné : <strong>{F(totalQuotasAssignes)} L</strong></span>
              <span>🔵 Disponible : <strong>{F(quotaDisponible)} L</strong></span>
            </div>
          )}

          {/* Liste transporteurs */}
          <div className="space-y-2">
            {transporteurs.length === 0 && (
              <p className="text-gray-400 text-sm text-center py-6">Aucun véhicule dans ce programme.</p>
            )}
            {transporteurs.map((t) => {
              const conso = n(t.volume_consomme);
              const autorise = n(t.volume_autorise);
              const restant = Math.max(0, autorise - conso);
              const pct = autorise > 0 ? Math.min(100, (conso / autorise) * 100) : 0;
              return (
                <div key={t.id} className={`border rounded-xl p-4 ${t.actif ? "border-gray-200 bg-white" : "border-gray-100 bg-gray-50 opacity-60"}`}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-mono font-bold text-sm text-gray-800">{t.immatriculation}</span>
                        {t.type_vehicule && <span className="text-xs bg-gray-100 text-gray-600 px-2 py-0.5 rounded-full">{t.type_vehicule}</span>}
                        {!t.actif && <span className="text-xs bg-orange-100 text-orange-700 px-2 py-0.5 rounded-full">Suspendu</span>}
                      </div>
                      {t.nom_prenom && <div className="text-xs text-gray-500 mt-0.5">{t.nom_prenom} {t.telephone ? `· ${t.telephone}` : ""}</div>}
                      {!modeGlobal && (
                        <>
                          <div className="mt-2 flex gap-3 text-xs text-gray-600 flex-wrap">
                            <span>Quota : <strong>{F(autorise)} L</strong></span>
                            <span>Consommé : <strong className="text-red-600">{F(conso)} L</strong></span>
                            <span>Restant : <strong className="text-green-600">{F(restant)} L</strong></span>
                          </div>
                          <div className="mt-1.5 h-1.5 rounded-full bg-gray-100 overflow-hidden w-full max-w-xs">
                            <div className="h-full rounded-full bg-blue-500 transition-all" style={{ width: `${pct}%` }} />
                          </div>
                        </>
                      )}
                    </div>
                    <div className="flex flex-col gap-1 items-end">
                      {!modeGlobal && (
                        editId === t.id ? (
                          <div className="flex items-center gap-1">
                            <input type="number" min="0" step="10" className="w-20 border border-blue-300 rounded px-2 py-1 text-xs" value={editQuota} onChange={(e) => setEditQuota(e.target.value)} />
                            <button onClick={() => handleSaveQuota(t.id)} className="text-xs bg-blue-600 text-white px-2 py-1 rounded">OK</button>
                            <button onClick={() => setEditId(null)} className="text-xs bg-gray-200 text-gray-700 px-2 py-1 rounded">×</button>
                          </div>
                        ) : (
                          <button onClick={() => { setEditId(t.id); setEditQuota(String(autorise)); }} className="text-xs text-blue-600 hover:underline">✏️ Quota</button>
                        )
                      )}
                      <button onClick={() => toggleActif(t.id)} className={`text-xs px-2 py-1 rounded ${t.actif ? "bg-orange-100 text-orange-700" : "bg-green-100 text-green-700"}`}>
                        {t.actif ? "⏸ Suspendre" : "▶️ Réactiver"}
                      </button>
                      {conso === 0 && (
                        <button onClick={() => handleSupprimer(t.id)} className="text-xs text-red-500 hover:underline">🗑 Retirer</button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Ajout véhicule */}
          {ajout ? (
            <div className="border-2 border-dashed border-emerald-300 rounded-xl p-4 space-y-3 bg-emerald-50">
              <div className="font-semibold text-sm text-emerald-800">➕ Ajouter un véhicule</div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-gray-600 mb-1">Immatriculation *</label>
                  <input className="w-full border rounded px-2 py-1.5 text-sm uppercase" placeholder="DK-1234-AB" value={formAjout.immatriculation} onChange={(e) => setFormA("immatriculation", e.target.value.toUpperCase())} />
                </div>
                <div>
                  <label className="block text-xs text-gray-600 mb-1">Type véhicule</label>
                  <select className="w-full border rounded px-2 py-1.5 text-sm" value={formAjout.type_vehicule} onChange={(e) => setFormA("type_vehicule", e.target.value)}>
                    {TYPES_VEHICULE.map((tv) => <option key={tv}>{tv}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-gray-600 mb-1">Nom Chauffeur</label>
                  <input className="w-full border rounded px-2 py-1.5 text-sm" placeholder="Nom complet" value={formAjout.nom_prenom} onChange={(e) => setFormA("nom_prenom", e.target.value)} />
                </div>
                <div>
                  <label className="block text-xs text-gray-600 mb-1">Téléphone</label>
                  <input className="w-full border rounded px-2 py-1.5 text-sm" placeholder="+221 77..." value={formAjout.telephone} onChange={(e) => setFormA("telephone", e.target.value)} />
                </div>
                {!modeGlobal && (
                  <div className="col-span-2">
                    <label className="block text-xs text-gray-600 mb-1">Volume autorisé (L) *</label>
                    <input type="number" min="1" step="10" max={quotaDisponible} className="w-full border rounded px-2 py-1.5 text-sm" placeholder={`Max disponible : ${F(quotaDisponible)} L`} value={formAjout.volume_autorise} onChange={(e) => setFormA("volume_autorise", e.target.value)} />
                  </div>
                )}
              </div>
              <div className="flex gap-2 justify-end">
                <button onClick={() => setAjout(false)} className="text-sm px-3 py-1.5 border rounded text-gray-600">Annuler</button>
                <button onClick={handleAjouter} className="text-sm px-4 py-1.5 bg-emerald-600 text-white rounded font-semibold">Ajouter</button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => setAjout(true)}
              className="w-full border-2 border-dashed border-gray-200 rounded-xl py-3 text-sm text-gray-500 hover:border-emerald-400 hover:text-emerald-600 transition"
            >
              ➕ Ajouter un véhicule
            </button>
          )}
        </div>

        {/* Footer */}
        <div className="border-t px-6 py-4 flex gap-3 justify-end flex-shrink-0 bg-gray-50">
          <button onClick={onClose} className="px-4 py-2 text-sm border rounded-lg text-gray-700 hover:bg-gray-100">Fermer sans sauvegarder</button>
          <button onClick={handleSauvegarder} disabled={loading} className="px-6 py-2 text-sm font-semibold rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 flex items-center gap-2">
            {loading ? "⏳ Sauvegarde…" : "💾 Sauvegarder la flotte"}
          </button>
        </div>
      </div>
    </div>
  );
}
