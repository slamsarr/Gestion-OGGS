import { useState, useEffect } from "react";
import { n, F, todayISO } from "../lib/calcul";
import { imputerConsommationProgramme } from "../lib/api";
import { envoyerNotificationPlateforme, NOTIF_TYPES } from "../lib/notifications-plateforme";
import { ouvrirWhatsApp } from "../lib/notifications-client";
import { messageConsommationPartielle } from "../lib/notifications-client";

const PRODUITS = ["GASOIL", "SUPER", "SP95", "PETRO"];

export default function SaisieConsommationBonModal({ programme, onClose, onDone, stationNom = "Station STAR ENERGY", pompiste = {} }) {
  const [form, setForm] = useState({
    immatriculation: "",
    transporteur_id: "",
    volume_autorise_l: 0,
    volume_distribue_l: "",
    numero_bon: "",
    pompiste_nom: pompiste?.nom_complet || pompiste?.nom || "",
    produit: "GASOIL",
    date: todayISO(),
    commentaire: "",
  });
  const [loading, setLoading] = useState(false);
  const [erreur, setErreur] = useState("");
  const [succes, setSucces] = useState(false);
  const [transporteurSelectionne, setTransporteurSelectionne] = useState(null);

  const prog = programme || {};
  const transporteurs = Array.isArray(prog.transporteurs) ? prog.transporteurs.filter((t) => t.actif !== false) : [];
  const modeGlobal = (prog.mode_gestion || "").toLowerCase().includes("global");

  const volumeRestantProgramme = n(prog.volume_restant ?? prog.volume_restant_l ?? 0);
  const volumeDistribue = n(form.volume_distribue_l);
  const volumeAutoriseTrans = n(form.volume_autorise_l);
  const volumeRetour = Math.max(0, volumeAutoriseTrans - volumeDistribue);
  const isPartiel = volumeAutoriseTrans > 0 && volumeDistribue > 0 && volumeRetour > 0;
  const soldeApres = Math.max(0, volumeRestantProgramme - volumeDistribue);

  function handleSelectTransporteur(e) {
    const id = e.target.value;
    if (!id) {
      setTransporteurSelectionne(null);
      setForm((f) => ({ ...f, transporteur_id: "", immatriculation: "", volume_autorise_l: 0 }));
      return;
    }
    const t = transporteurs.find((x) => x.id === id);
    if (t) {
      setTransporteurSelectionne(t);
      const autorise = modeGlobal
        ? volumeRestantProgramme
        : n(t.volume_restant ?? t.volume_restant_l ?? t.volume_autorise ?? t.volume_alloue_l ?? 0);
      setForm((f) => ({
        ...f,
        transporteur_id: t.id,
        immatriculation: t.immatriculation || "",
        volume_autorise_l: autorise,
      }));
    }
  }

  function set(k, v) {
    setErreur("");
    setForm((f) => ({ ...f, [k]: v }));
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setErreur("");
    if (!form.immatriculation.trim() && !form.transporteur_id) {
      setErreur("Veuillez sélectionner ou saisir un véhicule.");
      return;
    }
    if (volumeDistribue <= 0) {
      setErreur("Le volume distribué doit être supérieur à 0.");
      return;
    }
    if (volumeDistribue > volumeRestantProgramme) {
      setErreur(`Volume distribué (${F(volumeDistribue)} L) dépasse le solde programme (${F(volumeRestantProgramme)} L).`);
      return;
    }
    setLoading(true);
    try {
      const res = await imputerConsommationProgramme({
        programme_id: prog.id,
        transporteur_id: form.transporteur_id || null,
        immatriculation: form.immatriculation,
        produit: form.produit,
        volume_litres: volumeDistribue,
        numero_bon: form.numero_bon,
        pompiste_nom: form.pompiste_nom,
        station_id: prog.station_id || "st-hann",
        date: form.date,
        commentaire: form.commentaire + (isPartiel ? ` [PARTIEL: autorisé ${F(volumeAutoriseTrans)}L, distribué ${F(volumeDistribue)}L, retour ${F(volumeRetour)}L]` : ""),
      });

      if (!res.ok) {
        setErreur(res.error || "Erreur lors de l'imputation.");
        setLoading(false);
        return;
      }

      // Notification in-app
      envoyerNotificationPlateforme({
        titre: isPartiel ? "Distribution partielle enregistrée" : "Consommation enregistrée",
        message: `${form.immatriculation} — ${F(volumeDistribue)} L distribués${isPartiel ? ` (retour : ${F(volumeRetour)} L)` : ""}`,
        type: isPartiel ? NOTIF_TYPES.ALERTE : NOTIF_TYPES.SUCCES,
        programme_id: prog.id,
        icone: "⛽",
      });

      // WhatsApp auto
      const tel = prog.client_telephone || transporteurSelectionne?.telephone || "";
      if (tel) {
        const msg = messageConsommationPartielle({
          clientNom: prog.client_nom || "Client",
          transporteurNom: transporteurSelectionne?.nom_prenom || form.immatriculation,
          immatriculation: form.immatriculation,
          volumeAutorise: volumeAutoriseTrans,
          volumeDistribue,
          volumeRetour,
          soldeRestant: res.programme?.volume_restant ?? soldeApres,
          programmeNumero: prog.numero_programme || "—",
          stationNom,
          pompiste: form.pompiste_nom,
          numeroBon: form.numero_bon,
          date: form.date,
        });
        ouvrirWhatsApp(tel, msg);
      }

      setSucces(true);
      setTimeout(() => { onDone && onDone(res); }, 1200);
    } catch (err) {
      setErreur("Erreur inattendue : " + (err?.message || String(err)));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg flex flex-col max-h-[90vh] overflow-hidden">
        {/* Header */}
        <div className="bg-gradient-to-r from-blue-700 to-blue-500 text-white px-6 py-4 flex items-center justify-between flex-shrink-0">
          <div>
            <div className="font-bold text-lg">⛽ Saisie Consommation</div>
            <div className="text-blue-100 text-xs mt-0.5">Programme {prog.numero_programme || "—"} · Solde : {F(volumeRestantProgramme)} L</div>
          </div>
          <button onClick={onClose} className="text-white/70 hover:text-white text-2xl leading-none">×</button>
        </div>

        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto p-6 space-y-4">
          {succes && (
            <div className="bg-green-50 border border-green-200 text-green-800 rounded-xl p-3 text-sm flex items-center gap-2">
              ✅ Consommation enregistrée avec succès !
            </div>
          )}
          {erreur && (
            <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-3 text-sm">{erreur}</div>
          )}

          {/* Sélection transporteur */}
          {transporteurs.length > 0 && (
            <div>
              <label className="block text-xs font-semibold text-gray-600 mb-1">Véhicule / Transporteur *</label>
              <select
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
                value={form.transporteur_id}
                onChange={handleSelectTransporteur}
              >
                <option value="">— Sélectionner —</option>
                {transporteurs.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.immatriculation} · {t.nom_prenom || t.nom || "Chauffeur"} · Quota restant : {F(n(t.volume_restant ?? t.volume_restant_l ?? t.volume_autorise ?? 0))} L
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Immatriculation manuelle si pas de liste */}
          <div>
            <label className="block text-xs font-semibold text-gray-600 mb-1">Immatriculation *</label>
            <input
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 uppercase"
              placeholder="Ex: DK-1234-AB"
              value={form.immatriculation}
              onChange={(e) => set("immatriculation", e.target.value.toUpperCase())}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            {/* Volume autorisé */}
            <div>
              <label className="block text-xs font-semibold text-gray-600 mb-1">Volume autorisé (L)</label>
              <input
                type="number"
                min="0"
                step="0.5"
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-gray-50"
                value={form.volume_autorise_l}
                onChange={(e) => set("volume_autorise_l", e.target.value)}
              />
              <p className="text-xs text-gray-400 mt-0.5">Quota alloué au véhicule</p>
            </div>

            {/* Volume distribué */}
            <div>
              <label className="block text-xs font-semibold text-gray-600 mb-1">Volume distribué (L) *</label>
              <input
                type="number"
                min="0.5"
                step="0.5"
                max={Math.min(volumeAutoriseTrans || volumeRestantProgramme, volumeRestantProgramme)}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
                placeholder="Litres réellement pompés"
                value={form.volume_distribue_l}
                onChange={(e) => set("volume_distribue_l", e.target.value)}
                required
              />
            </div>
          </div>

          {/* Résumé partiel */}
          {volumeDistribue > 0 && (
            <div className={`rounded-xl p-3 text-sm border ${isPartiel ? "bg-amber-50 border-amber-200" : "bg-green-50 border-green-200"}`}>
              {isPartiel ? (
                <div className="space-y-1">
                  <div className="font-semibold text-amber-800">⚠️ Distribution partielle</div>
                  <div className="text-amber-700">Autorisé : <strong>{F(volumeAutoriseTrans)} L</strong></div>
                  <div className="text-amber-700">Distribué : <strong>{F(volumeDistribue)} L</strong></div>
                  <div className="text-amber-700">Retour programme : <strong>{F(volumeRetour)} L</strong></div>
                  <div className="text-amber-700">Solde après : <strong>{F(soldeApres)} L</strong></div>
                </div>
              ) : (
                <div className="text-green-700">✅ Distribution complète · Solde après : <strong>{F(soldeApres)} L</strong></div>
              )}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-gray-600 mb-1">N° Bon</label>
              <input
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                placeholder="Numéro du bon physique"
                value={form.numero_bon}
                onChange={(e) => set("numero_bon", e.target.value)}
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-600 mb-1">Produit</label>
              <select
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                value={form.produit}
                onChange={(e) => set("produit", e.target.value)}
              >
                {PRODUITS.map((p) => <option key={p}>{p}</option>)}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-gray-600 mb-1">Nom Pompiste</label>
              <input
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                placeholder="Nom du pompiste"
                value={form.pompiste_nom}
                onChange={(e) => set("pompiste_nom", e.target.value)}
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-600 mb-1">Date</label>
              <input
                type="date"
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                value={form.date}
                onChange={(e) => set("date", e.target.value)}
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-600 mb-1">Commentaire</label>
            <textarea
              rows={2}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm resize-none"
              placeholder="Observations…"
              value={form.commentaire}
              onChange={(e) => set("commentaire", e.target.value)}
            />
          </div>
        </form>

        {/* Footer */}
        <div className="border-t px-6 py-4 flex gap-3 justify-end flex-shrink-0 bg-gray-50">
          <button type="button" onClick={onClose} className="px-4 py-2 text-sm border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-100 transition">
            Annuler
          </button>
          <button
            onClick={handleSubmit}
            disabled={loading || succes}
            className="px-6 py-2 text-sm font-semibold rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 transition flex items-center gap-2"
          >
            {loading ? "⏳ Enregistrement…" : succes ? "✅ Enregistré" : "⛽ Enregistrer la consommation"}
          </button>
        </div>
      </div>
    </div>
  );
}
