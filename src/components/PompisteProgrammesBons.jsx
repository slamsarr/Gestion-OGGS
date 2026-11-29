/**
 * PompisteProgrammesBons.jsx
 * Onglet "Gestion des Programmes de Bons" intégré dans le compte pompiste.
 *
 * Fonctionnalités :
 * - Tableau de bord KPI (programmes, volumes, demandes en attente)
 * - Liste des programmes de la station avec filtre par statut / véhicule / période
 * - Fiche détaillée par programme (flotte, historique consommations, soldes)
 * - Enregistrement d'un service (complet ou partiel)
 * - Signalement d'absence de véhicule
 * - Soumission de demandes de régularisation (11 types)
 * - Consultation des décisions gérant
 * - Blocage automatique dépassement de solde
 * - Notifications in-app + WhatsApp à chaque action
 */

import { useState, useEffect, useCallback, useMemo } from "react";
import { useAuth } from "../context/AuthContext";
import {
  listProgrammesBons,
  imputerConsommationProgramme,
  listConsommationsProgramme,
  createDemandeRegularisation,
  listDemandesRegularisation,
  signalerAbsenceVehicule,
  TYPES_DEMANDE_REGULARISATION,
  STATUTS_DEMANDE,
} from "../lib/api";
import { F, n, todayISO, fmtDate, uuid } from "../lib/calcul";
import { calculerSyntheseProgramme, verifierEligibiliteDistribution } from "../lib/programmes-bons";
import {
  envoyerNotificationPlateforme,
  NOTIF_TYPES,
} from "../lib/notifications-plateforme";
import {
  ouvrirWhatsApp,
  messageServicePompiste,
  messageDemandeRegularisation,
  messageAbsenceVehicule,
  messageAnomalieProgramme,
} from "../lib/notifications-client";

// ── Helpers visuels ──────────────────────────────────────────────────────────

const STATUT_CFG = {
  EN_ATTENTE:    { label: "En attente",    icon: "⏳", cls: "bg-yellow-100 text-yellow-800 border-yellow-300" },
  BROUILLON:     { label: "Brouillon",     icon: "📝", cls: "bg-gray-100 text-gray-700 border-gray-300" },
  INFO_DEMANDEE: { label: "Info demandée", icon: "🔵", cls: "bg-blue-100 text-blue-800 border-blue-300" },
  A_CORRIGER:    { label: "À corriger",    icon: "✏️", cls: "bg-orange-100 text-orange-800 border-orange-300" },
  VALIDE:        { label: "Validé",        icon: "✅", cls: "bg-teal-100 text-teal-800 border-teal-300" },
  ACTIF:         { label: "Actif",         icon: "🟢", cls: "bg-green-100 text-green-800 border-green-400 font-bold" },
  SUSPENDU:      { label: "Suspendu",      icon: "⏸️", cls: "bg-orange-100 text-orange-700 border-orange-300" },
  EPUISE:        { label: "Épuisé",        icon: "🔴", cls: "bg-red-100 text-red-700 border-red-300" },
  EXPIRE:        { label: "Expiré",        icon: "⌛", cls: "bg-red-50 text-red-600 border-red-200" },
  REFUSE:        { label: "Refusé",        icon: "❌", cls: "bg-red-100 text-red-800 border-red-300" },
  CLOTURE:       { label: "Clôturé",       icon: "🔒", cls: "bg-gray-200 text-gray-600 border-gray-400" },
};

function StatutBadge({ statut }) {
  const cfg = STATUT_CFG[(statut || "").toUpperCase()] || { label: statut, icon: "•", cls: "bg-gray-100 text-gray-700" };
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full border ${cfg.cls}`}>
      {cfg.icon} {cfg.label}
    </span>
  );
}

function Jauge({ val, total, h = "h-2" }) {
  const pct = total > 0 ? Math.min(100, (val / total) * 100) : 0;
  const color = pct > 90 ? "bg-red-500" : pct > 70 ? "bg-orange-400" : pct > 40 ? "bg-blue-500" : "bg-green-500";
  return (
    <div className={`${h} rounded-full bg-gray-100 overflow-hidden w-full`}>
      <div className={`h-full rounded-full transition-all duration-500 ${color}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

function KpiCard({ icon, label, value, sub, color = "blue" }) {
  const colors = {
    blue: "from-blue-50 to-blue-100 border-blue-200 text-blue-700",
    green: "from-green-50 to-green-100 border-green-200 text-green-700",
    orange: "from-orange-50 to-orange-100 border-orange-200 text-orange-700",
    red: "from-red-50 to-red-100 border-red-200 text-red-700",
    purple: "from-purple-50 to-purple-100 border-purple-200 text-purple-700",
    gray: "from-gray-50 to-gray-100 border-gray-200 text-gray-600",
  };
  return (
    <div className={`bg-gradient-to-br ${colors[color]} border rounded-xl p-3 text-center`}>
      <div className="text-2xl mb-1">{icon}</div>
      <div className="text-xl font-black">{value}</div>
      <div className="text-xs font-semibold mt-0.5">{label}</div>
      {sub && <div className="text-[10px] mt-0.5 opacity-70">{sub}</div>}
    </div>
  );
}

// ── Modal saisie service ─────────────────────────────────────────────────────

function ModalService({ programme, onClose, onDone, profil, stationNom }) {
  const synthese = calculerSyntheseProgramme(programme);
  const transporteurs = synthese.transporteurs || [];
  const [immat, setImmat] = useState("");
  const [transId, setTransId] = useState("");
  const [volume, setVolume] = useState("");
  const [commentaire, setCommentaire] = useState("");
  const [erreur, setErreur] = useState("");
  const [loading, setLoading] = useState(false);
  const [check, setCheck] = useState(null);

  // Vérification en temps réel
  useEffect(() => {
    if (!volume || !programme) { setCheck(null); return; }
    const vol = n(volume);
    if (vol <= 0) { setCheck(null); return; }
    const immatriculation = immat.trim().toUpperCase();
    const c = verifierEligibiliteDistribution(programme, {
      transporteur_id: transId || null,
      immatriculation,
      produit: programme.produit || programme.type_carburant || "GASOIL",
      volume_souhaite: vol,
      date_distribution: todayISO(),
    });
    setCheck(c);
  }, [volume, immat, transId, programme]);

  const handleSubmit = async () => {
    setErreur("");
    const vol = n(volume);
    if (vol <= 0) { setErreur("Volume doit être > 0"); return; }
    if (!check?.eligible) { setErreur(check?.motif || "Distribution non autorisée"); return; }

    setLoading(true);
    const immatriculation = immat.trim().toUpperCase();
    const res = await imputerConsommationProgramme({
      programme_id: programme.id,
      transporteur_id: transId || null,
      immatriculation,
      produit: programme.produit || programme.type_carburant || "GASOIL",
      volume_litres: vol,
      pompiste_id: profil?.id || "",
      pompiste_nom: profil?.nom_complet || "Pompiste",
      station_id: programme.station_id || profil?.station_id || "st-hann",
      commentaire,
    });

    if (!res.ok) { setErreur(res.error || "Erreur lors de l'enregistrement"); setLoading(false); return; }

    const progMaj = res.programme;
    const synthNew = calculerSyntheseProgramme(progMaj);
    const complet = vol >= synthese.volume_restant;

    // Notification in-app
    envoyerNotificationPlateforme({
      type: complet ? NOTIF_TYPES.SERVICE_COMPLET : NOTIF_TYPES.SERVICE_PARTIEL,
      titre: complet ? "✅ Service complet enregistré" : "⚡ Service partiel enregistré",
      message: `${vol} L distribués sur ${programme.numero_programme} — Véhicule ${immatriculation || "—"} — Solde restant : ${F(synthNew.volume_restant)} L`,
    });

    // WhatsApp gérant
    const tel = programme.telephone_contact || profil?.telephone || "";
    if (tel) {
      ouvrirWhatsApp(tel, messageServicePompiste({
        stationNom,
        programmeNumero: programme.numero_programme,
        immatriculation,
        transporteurNom: "",
        pompiste: profil?.nom_complet || "Pompiste",
        produit: programme.produit || "GASOIL",
        volumeAutorise: synthese.volume_total,
        volumeServi: vol,
        soldeRestant: synthNew.volume_restant,
        complet,
        date: todayISO(),
      }));
    }

    setLoading(false);
    onDone(res.programme);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-3">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md overflow-hidden">
        {/* Header */}
        <div className="bg-gradient-to-r from-blue-700 to-indigo-700 text-white px-5 py-4 flex items-center justify-between">
          <div>
            <div className="font-black text-lg">⛽ Enregistrer un service</div>
            <div className="text-blue-200 text-xs mt-0.5">{programme.numero_programme} — Solde : {F(synthese.volume_restant)} L</div>
          </div>
          <button onClick={onClose} className="text-white/70 hover:text-white text-2xl leading-none">×</button>
        </div>

        <div className="p-5 space-y-4">
          {/* Jauge globale */}
          <div>
            <div className="flex justify-between text-xs text-gray-500 mb-1">
              <span>Consommé : {F(synthese.volume_consomme)} L</span>
              <span>Total : {F(synthese.volume_total)} L</span>
            </div>
            <Jauge val={synthese.volume_consomme} total={synthese.volume_total} h="h-3" />
          </div>

          {/* Sélecteur véhicule */}
          {transporteurs.length > 0 && (
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">🚗 Véhicule du programme</label>
              <select
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
                value={transId}
                onChange={(e) => {
                  const t = transporteurs.find((t) => t.id === e.target.value);
                  setTransId(e.target.value);
                  if (t) setImmat(t.immatriculation || "");
                }}
              >
                <option value="">— Sélectionner un véhicule —</option>
                {transporteurs.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.immatriculation} — {t.nom_prenom || "Chauffeur"} · Restant : {F(t.volume_restant)} L
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Immatriculation libre */}
          <div>
            <label className="block text-xs font-bold text-gray-700 mb-1">Immatriculation</label>
            <input
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm font-mono uppercase focus:outline-none focus:ring-2 focus:ring-blue-400"
              placeholder="DK-1234-AB"
              value={immat}
              onChange={(e) => setImmat(e.target.value.toUpperCase())}
            />
          </div>

          {/* Volume */}
          <div>
            <label className="block text-xs font-bold text-gray-700 mb-1">Volume réellement servi (Litres)</label>
            <input
              type="number"
              min={0}
              step={0.01}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-400"
              placeholder="Ex : 80"
              value={volume}
              onChange={(e) => setVolume(e.target.value)}
            />
            {/* Aperçu en temps réel */}
            {check && volume > 0 && (
              <div className={`mt-1.5 text-xs rounded-lg px-3 py-2 ${check.eligible ? "bg-green-50 text-green-800 border border-green-200" : "bg-red-50 text-red-800 border border-red-200"}`}>
                {check.eligible
                  ? `✅ Distribution autorisée — Solde après service : ${F(Math.max(0, (check.solde_restant_l || synthese.volume_restant) - n(volume)))} L`
                  : `❌ ${check.motif}`}
              </div>
            )}
          </div>

          {/* Commentaire */}
          <div>
            <label className="block text-xs font-bold text-gray-700 mb-1">Commentaire (optionnel)</label>
            <textarea
              rows={2}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 resize-none"
              placeholder="Observations…"
              value={commentaire}
              onChange={(e) => setCommentaire(e.target.value)}
            />
          </div>

          {erreur && <div className="bg-red-50 border border-red-200 text-red-700 rounded-lg px-3 py-2 text-sm">{erreur}</div>}

          <div className="flex gap-3 pt-1">
            <button onClick={onClose} className="flex-1 py-2.5 rounded-xl border border-gray-200 text-gray-600 font-semibold text-sm hover:bg-gray-50 transition">
              Annuler
            </button>
            <button
              onClick={handleSubmit}
              disabled={loading || !check?.eligible}
              className="flex-1 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-black text-sm transition"
            >
              {loading ? "Enregistrement…" : "✅ Confirmer le service"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Modal absence véhicule ───────────────────────────────────────────────────

function ModalAbsence({ programme, onClose, onDone, profil, stationNom }) {
  const synthese = calculerSyntheseProgramme(programme);
  const transporteurs = synthese.transporteurs || [];
  const [immat, setImmat] = useState("");
  const [transId, setTransId] = useState("");
  const [motif, setMotif] = useState("Véhicule non présenté à la station");
  const [loading, setLoading] = useState(false);

  const handleSubmit = async () => {
    setLoading(true);
    const immatriculation = immat.trim().toUpperCase() || (transporteurs.find((t) => t.id === transId)?.immatriculation || "");
    await signalerAbsenceVehicule({
      programme_id: programme.id,
      immatriculation,
      transporteur_id: transId || null,
      pompiste_id: profil?.id || "",
      pompiste_nom: profil?.nom_complet || "Pompiste",
      station_id: programme.station_id || profil?.station_id || "st-hann",
      motif,
      date: todayISO(),
    });

    envoyerNotificationPlateforme({
      type: NOTIF_TYPES.ABSENCE_VEHICULE || "ABSENCE_VEHICULE",
      titre: "🚫 Absence de véhicule signalée",
      message: `Programme ${programme.numero_programme} — Véhicule ${immatriculation || "—"} non présenté.`,
    });

    const tel = programme.telephone_contact || "";
    if (tel) {
      ouvrirWhatsApp(tel, messageAbsenceVehicule({
        stationNom,
        programmeNumero: programme.numero_programme,
        immatriculation,
        pompiste: profil?.nom_complet || "Pompiste",
        motif,
        soldeRestant: synthese.volume_restant,
        date: todayISO(),
      }));
    }

    setLoading(false);
    onDone();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-3">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden">
        <div className="bg-orange-600 text-white px-5 py-4 flex items-center justify-between">
          <div className="font-black">🚫 Signaler une absence</div>
          <button onClick={onClose} className="text-white/70 hover:text-white text-2xl">×</button>
        </div>
        <div className="p-5 space-y-4">
          <p className="text-sm text-gray-600">Programme <strong>{programme.numero_programme}</strong> — Solde : <strong>{F(synthese.volume_restant)} L</strong></p>

          {transporteurs.length > 0 && (
            <select className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" value={transId}
              onChange={(e) => { const t = transporteurs.find((t) => t.id === e.target.value); setTransId(e.target.value); if (t) setImmat(t.immatriculation || ""); }}>
              <option value="">— Sélectionner le véhicule absent —</option>
              {transporteurs.map((t) => <option key={t.id} value={t.id}>{t.immatriculation} — {t.nom_prenom}</option>)}
            </select>
          )}

          <input className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm font-mono uppercase" placeholder="Immatriculation" value={immat} onChange={(e) => setImmat(e.target.value.toUpperCase())} />

          <div>
            <label className="block text-xs font-bold text-gray-700 mb-1">Motif de l'absence</label>
            <textarea rows={2} className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm resize-none" value={motif} onChange={(e) => setMotif(e.target.value)} />
          </div>

          <div className="flex gap-3">
            <button onClick={onClose} className="flex-1 py-2 rounded-xl border text-gray-600 font-semibold text-sm hover:bg-gray-50">Annuler</button>
            <button onClick={handleSubmit} disabled={loading} className="flex-1 py-2 rounded-xl bg-orange-600 hover:bg-orange-700 text-white font-black text-sm disabled:opacity-50">
              {loading ? "…" : "Confirmer l'absence"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Modal demande de régularisation ─────────────────────────────────────────

function ModalRegularisation({ programme, onClose, onDone, profil, stationNom }) {
  const synthese = calculerSyntheseProgramme(programme);
  const transporteurs = synthese.transporteurs || [];
  const [typeDemande, setTypeDemande] = useState("AUTRE");
  const [immat, setImmat] = useState("");
  const [transId, setTransId] = useState("");
  const [volSupp, setVolSupp] = useState("");
  const [motif, setMotif] = useState("");
  const [commentaire, setCommentaire] = useState("");
  const [loading, setLoading] = useState(false);
  const [erreur, setErreur] = useState("");

  const handleSubmit = async () => {
    if (!motif.trim()) { setErreur("Le motif est obligatoire"); return; }
    setErreur(""); setLoading(true);

    const typeCfg = TYPES_DEMANDE_REGULARISATION[typeDemande];
    const immatriculation = immat.trim().toUpperCase() || (transporteurs.find((t) => t.id === transId)?.immatriculation || "");

    const res = await createDemandeRegularisation({
      programme_id: programme.id,
      numero_programme: programme.numero_programme,
      station_id: programme.station_id || profil?.station_id || "st-hann",
      client_code: programme.client_code || "",
      client_nom: programme.client_nom || "",
      pompiste_id: profil?.id || "",
      pompiste_nom: profil?.nom_complet || "Pompiste",
      type_demande: typeDemande,
      immatriculation,
      transporteur_id: transId || null,
      volume_autorise: synthese.volume_total,
      volume_servi: synthese.volume_consomme,
      volume_restant: synthese.volume_restant,
      volume_demande_supp: n(volSupp),
      motif,
      commentaire,
      date: todayISO(),
    });

    if (!res.ok) { setErreur(res.error || "Erreur"); setLoading(false); return; }

    envoyerNotificationPlateforme({
      type: "DEMANDE_REGULARISATION",
      titre: `📋 Demande de régularisation soumise`,
      message: `${typeCfg?.label || typeDemande} — Programme ${programme.numero_programme} — Par ${profil?.nom_complet || "Pompiste"}`,
    });

    const tel = programme.telephone_contact || "";
    if (tel) {
      ouvrirWhatsApp(tel, messageDemandeRegularisation({
        stationNom,
        programmeNumero: programme.numero_programme,
        immatriculation,
        pompiste: profil?.nom_complet || "Pompiste",
        typeDemande: typeCfg?.label || typeDemande,
        volumeAutorise: synthese.volume_total,
        volumeServi: synthese.volume_consomme,
        volumeRestant: synthese.volume_restant,
        motif,
        date: todayISO(),
      }));
    }

    setLoading(false);
    onDone();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-3 overflow-y-auto">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg my-4 overflow-hidden">
        <div className="bg-gradient-to-r from-purple-700 to-indigo-700 text-white px-5 py-4 flex items-center justify-between">
          <div>
            <div className="font-black text-lg">📋 Demande de régularisation</div>
            <div className="text-purple-200 text-xs">{programme.numero_programme} — {profil?.nom_complet}</div>
          </div>
          <button onClick={onClose} className="text-white/70 hover:text-white text-2xl">×</button>
        </div>

        <div className="p-5 space-y-4">
          {/* Résumé programme */}
          <div className="bg-gray-50 rounded-xl p-3 grid grid-cols-3 gap-2 text-center text-xs">
            <div><div className="font-bold text-gray-800">{F(synthese.volume_total)} L</div><div className="text-gray-500">Autorisé</div></div>
            <div><div className="font-bold text-orange-600">{F(synthese.volume_consomme)} L</div><div className="text-gray-500">Servi</div></div>
            <div><div className="font-bold text-green-600">{F(synthese.volume_restant)} L</div><div className="text-gray-500">Restant</div></div>
          </div>

          {/* Type de demande */}
          <div>
            <label className="block text-xs font-bold text-gray-700 mb-1">Nature de la demande *</label>
            <select className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" value={typeDemande} onChange={(e) => setTypeDemande(e.target.value)}>
              {Object.values(TYPES_DEMANDE_REGULARISATION).map((t) => (
                <option key={t.code} value={t.code}>{t.icon} {t.label}</option>
              ))}
            </select>
          </div>

          {/* Véhicule */}
          {transporteurs.length > 0 && (
            <select className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" value={transId}
              onChange={(e) => { const t = transporteurs.find((t) => t.id === e.target.value); setTransId(e.target.value); if (t) setImmat(t.immatriculation || ""); }}>
              <option value="">— Véhicule concerné (optionnel) —</option>
              {transporteurs.map((t) => <option key={t.id} value={t.id}>{t.immatriculation} — {t.nom_prenom}</option>)}
            </select>
          )}
          <input className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm font-mono uppercase" placeholder="Immatriculation" value={immat} onChange={(e) => setImmat(e.target.value.toUpperCase())} />

          {/* Volume supplémentaire si demande de dépassement */}
          {typeDemande === "DEPASSEMENT_DEMANDE" && (
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Volume supplémentaire demandé (L)</label>
              <input type="number" min={0} className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" placeholder="Ex : 50" value={volSupp} onChange={(e) => setVolSupp(e.target.value)} />
            </div>
          )}

          {/* Motif */}
          <div>
            <label className="block text-xs font-bold text-gray-700 mb-1">Motif détaillé *</label>
            <textarea rows={3} className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm resize-none" placeholder="Décrivez la situation rencontrée…" value={motif} onChange={(e) => setMotif(e.target.value)} />
          </div>

          {/* Commentaire additionnel */}
          <div>
            <label className="block text-xs font-bold text-gray-700 mb-1">Commentaire additionnel (optionnel)</label>
            <textarea rows={2} className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm resize-none" placeholder="Informations complémentaires…" value={commentaire} onChange={(e) => setCommentaire(e.target.value)} />
          </div>

          {erreur && <div className="bg-red-50 border border-red-200 text-red-700 rounded-lg px-3 py-2 text-sm">{erreur}</div>}

          <div className="flex gap-3 pt-1">
            <button onClick={onClose} className="flex-1 py-2.5 rounded-xl border text-gray-600 font-semibold text-sm hover:bg-gray-50">Annuler</button>
            <button onClick={handleSubmit} disabled={loading} className="flex-1 py-2.5 rounded-xl bg-purple-700 hover:bg-purple-800 text-white font-black text-sm disabled:opacity-50">
              {loading ? "Envoi…" : "📤 Soumettre au gérant"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Fiche détaillée programme ────────────────────────────────────────────────

function FicheProgramme({ programme, onRetour, profil, stationNom, onRefresh }) {
  const synthese = calculerSyntheseProgramme(programme);
  const statut = (programme.statut || "").toUpperCase();
  const peutServir = statut === "ACTIF";

  const [consommations, setConsommations] = useState([]);
  const [demandes, setDemandes] = useState([]);
  const [onglet, setOnglet] = useState("resume"); // resume | flotte | historique | demandes
  const [modalService, setModalService] = useState(false);
  const [modalAbsence, setModalAbsence] = useState(false);
  const [modalRegul, setModalRegul] = useState(false);
  const [flash, setFlash] = useState("");

  const charger = useCallback(async () => {
    const [c, d] = await Promise.all([
      listConsommationsProgramme({ programme_id: programme.id }),
      listDemandesRegularisation({ programme_id: programme.id }),
    ]);
    setConsommations(c);
    setDemandes(d);
  }, [programme.id]);

  useEffect(() => { charger(); }, [charger]);

  const showFlash = (msg) => { setFlash(msg); setTimeout(() => setFlash(""), 3500); };

  const handleServiceDone = (progMaj) => {
    setModalService(false);
    showFlash("✅ Service enregistré avec succès");
    onRefresh(progMaj);
    charger();
  };

  return (
    <div className="space-y-4">
      {/* Bouton retour */}
      <button onClick={onRetour} className="flex items-center gap-2 text-sm text-gray-500 hover:text-gray-800 font-semibold transition">
        ← Retour à la liste
      </button>

      {flash && <div className="bg-green-50 border border-green-200 text-green-800 rounded-xl px-4 py-3 text-sm font-semibold">{flash}</div>}

      {/* En-tête programme */}
      <div className="bg-gradient-to-br from-slate-800 via-indigo-900 to-slate-800 text-white rounded-2xl p-5 shadow-xl">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 mb-4">
          <div>
            <div className="text-xs text-indigo-300 font-bold uppercase tracking-wider mb-1">Programme de bons</div>
            <div className="text-2xl font-black">{programme.numero_programme}</div>
            <div className="text-sm text-indigo-200 mt-1">{programme.client_nom || programme.objet_demande || "—"}</div>
            {programme.date_debut && programme.date_fin && (
              <div className="text-xs text-indigo-300 mt-0.5">📅 {fmtDate(programme.date_debut)} → {fmtDate(programme.date_fin)}</div>
            )}
          </div>
          <StatutBadge statut={programme.statut} />
        </div>

        {/* KPI volumes */}
        <div className="grid grid-cols-3 gap-2 mb-3">
          <div className="bg-white/10 rounded-xl p-3 text-center">
            <div className="text-xs text-indigo-200">Autorisé</div>
            <div className="font-black text-lg">{F(synthese.volume_total)} L</div>
          </div>
          <div className="bg-white/10 rounded-xl p-3 text-center">
            <div className="text-xs text-orange-200">Consommé</div>
            <div className="font-black text-lg text-orange-300">{F(synthese.volume_consomme)} L</div>
          </div>
          <div className="bg-white/10 rounded-xl p-3 text-center">
            <div className="text-xs text-green-200">Restant</div>
            <div className="font-black text-lg text-green-300">{F(synthese.volume_restant)} L</div>
          </div>
        </div>
        <Jauge val={synthese.volume_consomme} total={synthese.volume_total} h="h-2.5" />
        <div className="text-right text-xs text-indigo-300 mt-1">{synthese.pourcentage_consomme}% consommé</div>

        {/* Boutons actions pompiste */}
        {peutServir ? (
          <div className="flex flex-wrap gap-2 mt-4">
            <button onClick={() => setModalService(true)} className="flex-1 min-w-[130px] py-2.5 rounded-xl bg-green-500 hover:bg-green-400 text-white font-black text-sm transition shadow-lg">
              ⛽ Enregistrer un service
            </button>
            <button onClick={() => setModalAbsence(true)} className="flex-1 min-w-[130px] py-2.5 rounded-xl bg-orange-500 hover:bg-orange-400 text-white font-black text-sm transition">
              🚫 Signaler une absence
            </button>
            <button onClick={() => setModalRegul(true)} className="flex-1 min-w-[130px] py-2.5 rounded-xl bg-purple-600 hover:bg-purple-500 text-white font-black text-sm transition">
              📋 Demande au gérant
            </button>
          </div>
        ) : (
          <div className="mt-4 bg-white/10 rounded-xl px-4 py-3 text-sm text-indigo-200">
            {statut === "EN_ATTENTE" && "⏳ Ce programme attend validation par le gérant."}
            {statut === "VALIDE" && "✅ Ce programme est validé mais pas encore activé."}
            {statut === "SUSPENDU" && "⏸️ Ce programme est suspendu — contactez le gérant."}
            {statut === "EPUISE" && "🔴 Solde épuisé — aucune distribution possible."}
            {statut === "EXPIRE" && "⌛ Programme expiré — aucune distribution possible."}
            {statut === "CLOTURE" && "🔒 Programme clôturé."}
            {!["EN_ATTENTE","VALIDE","SUSPENDU","EPUISE","EXPIRE","CLOTURE"].includes(statut) && (
              <button onClick={() => setModalRegul(true)} className="mt-2 px-3 py-1.5 rounded-lg bg-purple-600 text-white text-xs font-semibold">📋 Faire une demande au gérant</button>
            )}
          </div>
        )}
      </div>

      {/* Onglets détails */}
      <div className="flex gap-1.5 flex-wrap">
        {[
          { id: "resume", label: "📊 Résumé" },
          { id: "flotte", label: `🚗 Flotte (${synthese.transporteurs?.length || 0})` },
          { id: "historique", label: `📋 Historique (${consommations.length})` },
          { id: "demandes", label: `📤 Mes demandes (${demandes.length})` },
        ].map((o) => (
          <button key={o.id} onClick={() => setOnglet(o.id)}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold transition ${onglet === o.id ? "bg-indigo-700 text-white shadow" : "bg-white border border-gray-200 text-gray-600 hover:bg-gray-50"}`}>
            {o.label}
          </button>
        ))}
      </div>

      {/* Contenu onglet résumé */}
      {onglet === "resume" && (
        <div className="bg-white rounded-xl border p-4 space-y-3 shadow-sm">
          <h3 className="font-bold text-gray-800 text-sm">Informations du programme</h3>
          {[
            ["Référence", programme.numero_programme],
            ["Client / Entreprise", programme.client_nom || programme.raison_sociale || "—"],
            ["Code client", programme.client_code || "—"],
            ["Carburant", programme.type_carburant || programme.produit || "—"],
            ["Mode de gestion", programme.mode_gestion === "PLAFONDS_INDIVIDUELS" ? "Plafonds individuels" : "Volume global partagé"],
            ["Période", programme.date_debut && programme.date_fin ? `${fmtDate(programme.date_debut)} → ${fmtDate(programme.date_fin)}` : "—"],
            ["Nb passages", programme.nb_passages ?? 0],
            ["Dernière distribution", programme.derniere_consommation_date ? fmtDate(programme.derniere_consommation_date) : "Aucune"],
            ["Objet", programme.objet_demande || programme.objet || "—"],
          ].map(([k, v]) => (
            <div key={k} className="flex justify-between items-center border-b border-gray-50 pb-1 last:border-0">
              <span className="text-xs text-gray-500">{k}</span>
              <span className="text-xs font-semibold text-gray-800 text-right max-w-[55%]">{v}</span>
            </div>
          ))}
        </div>
      )}

      {/* Contenu onglet flotte */}
      {onglet === "flotte" && (
        <div className="space-y-2">
          {synthese.transporteurs?.length === 0 && (
            <div className="bg-gray-50 rounded-xl p-6 text-center text-gray-400 text-sm">Aucun véhicule enregistré sur ce programme.</div>
          )}
          {synthese.transporteurs?.map((t, i) => {
            const pct = t.volume_autorise > 0 ? Math.min(100, (t.volume_consomme / t.volume_autorise) * 100) : 0;
            return (
              <div key={t.id || i} className="bg-white border rounded-xl p-4 shadow-sm">
                <div className="flex items-start justify-between gap-2 mb-2">
                  <div>
                    <div className="font-bold text-gray-900 text-sm">{t.immatriculation || "—"}</div>
                    <div className="text-xs text-gray-500">{t.nom_prenom || "Chauffeur"}{t.marque ? ` · ${t.marque}` : ""}</div>
                  </div>
                  <div className="text-right text-xs">
                    <div className="font-black text-green-600">{F(t.volume_restant)} L restants</div>
                    <div className="text-gray-400">{pct.toFixed(1)}% consommé</div>
                  </div>
                </div>
                <Jauge val={t.volume_consomme} total={t.volume_autorise} h="h-1.5" />
                <div className="flex justify-between text-xs text-gray-400 mt-1">
                  <span>Consommé : {F(t.volume_consomme)} L</span>
                  <span>Quota : {F(t.volume_autorise)} L</span>
                </div>
                {t.dernier_passage_date && (
                  <div className="text-xs text-gray-400 mt-0.5">Dernier passage : {fmtDate(t.dernier_passage_date)}</div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Contenu onglet historique */}
      {onglet === "historique" && (
        <div className="space-y-2">
          {consommations.length === 0 && (
            <div className="bg-gray-50 rounded-xl p-6 text-center text-gray-400 text-sm">Aucune opération enregistrée.</div>
          )}
          {consommations.map((c) => {
            const isAbsence = c.type_operation === "ABSENCE" || c.volume_litres === 0;
            return (
              <div key={c.id} className={`bg-white border rounded-xl p-3 shadow-sm ${isAbsence ? "border-orange-200" : "border-gray-100"}`}>
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-xs font-bold text-gray-800">
                      {isAbsence ? "🚫 Absence signalée" : `⛽ ${F(c.volume_litres)} L distribués`}
                    </div>
                    <div className="text-xs text-gray-500 mt-0.5">
                      {c.immatriculation ? `🚗 ${c.immatriculation}` : ""}{c.pompiste_nom ? ` · 👷 ${c.pompiste_nom}` : ""}
                    </div>
                    {c.commentaire && <div className="text-xs text-gray-400 mt-0.5 italic">{c.commentaire}</div>}
                  </div>
                  <div className="text-right text-xs text-gray-500 flex-shrink-0">
                    <div>{fmtDate(c.date || c.created_at?.split("T")[0])}</div>
                    {!isAbsence && c.solde_apres_l != null && (
                      <div className="text-green-600 font-semibold">Solde après : {F(c.solde_apres_l)} L</div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Contenu onglet demandes */}
      {onglet === "demandes" && (
        <div className="space-y-2">
          <button onClick={() => setModalRegul(true)}
            className="w-full py-2.5 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-black text-sm transition">
            ➕ Nouvelle demande de régularisation
          </button>
          {demandes.length === 0 && (
            <div className="bg-gray-50 rounded-xl p-6 text-center text-gray-400 text-sm">Aucune demande soumise.</div>
          )}
          {demandes.map((d) => {
            const typeCfg = TYPES_DEMANDE_REGULARISATION[d.type_demande] || {};
            const statutCfg = STATUTS_DEMANDE[(d.statut || "").toUpperCase()] || {};
            return (
              <div key={d.id} className="bg-white border rounded-xl p-4 shadow-sm space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-sm font-bold text-gray-800">{typeCfg.icon} {typeCfg.label || d.type_demande}</div>
                    <div className="text-xs text-gray-500 mt-0.5">{fmtDate(d.date)} · {d.immatriculation || "—"}</div>
                    <div className="text-xs text-gray-600 mt-1 italic">{d.motif}</div>
                  </div>
                  <span className={`text-xs font-bold px-2 py-0.5 rounded-full whitespace-nowrap ${statutCfg.color || "bg-gray-100 text-gray-700"}`}>
                    {statutCfg.label || d.statut}
                  </span>
                </div>
                {d.reponse_gerant && (
                  <div className="bg-blue-50 border border-blue-200 rounded-lg px-3 py-2 text-xs text-blue-800">
                    💬 Réponse gérant : <strong>{d.reponse_gerant}</strong>
                    {d.reponse_date && <span className="text-blue-500 ml-1">· {fmtDate(d.reponse_date.split("T")[0])}</span>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Modals */}
      {modalService && <ModalService programme={programme} onClose={() => setModalService(false)} onDone={handleServiceDone} profil={profil} stationNom={stationNom} />}
      {modalAbsence && <ModalAbsence programme={programme} onClose={() => setModalAbsence(false)} onDone={() => { setModalAbsence(false); showFlash("🚫 Absence enregistrée"); charger(); }} profil={profil} stationNom={stationNom} />}
      {modalRegul && <ModalRegularisation programme={programme} onClose={() => setModalRegul(false)} onDone={() => { setModalRegul(false); showFlash("📋 Demande soumise au gérant"); charger(); }} profil={profil} stationNom={stationNom} />}
    </div>
  );
}

// ── Composant principal exporté ──────────────────────────────────────────────

export default function PompisteProgrammesBons() {
  const { profil } = useAuth();
  const stationId = profil?.station_id || "st-hann";
  const stationNom = profil?.stations?.nom || `Station ${stationId.replace("st-", "").toUpperCase()}`;

  const [programmes, setProgrammes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(null);  // programme sélectionné pour fiche détaillée
  const [recherche, setRecherche] = useState("");
  const [filtreStatut, setFiltreStatut] = useState("TOUS");
  const [demandesTotales, setDemandesTotales] = useState([]);

  const charger = useCallback(async () => {
    setLoading(true);
    const [progs, dem] = await Promise.all([
      listProgrammesBons({ station_id: stationId }),
      listDemandesRegularisation({ station_id: stationId, pompiste_id: profil?.id }),
    ]);
    // Le pompiste voit les programmes ACTIFS de sa station (et SUSPENDU/VALIDE pour information)
    const visibles = progs.filter((p) => {
      const s = (p.statut || "").toUpperCase();
      return ["ACTIF", "VALIDE", "SUSPENDU", "EPUISE", "EXPIRE"].includes(s);
    });
    setProgrammes(visibles);
    setDemandesTotales(dem);
    setLoading(false);
  }, [stationId, profil?.id]);

  useEffect(() => { charger(); }, [charger]);

  // KPI tableau de bord
  const kpi = useMemo(() => {
    const actifs    = programmes.filter((p) => (p.statut || "").toUpperCase() === "ACTIF");
    const enCours   = actifs.length;
    const termines  = programmes.filter((p) => ["EPUISE","EXPIRE","CLOTURE"].includes((p.statut || "").toUpperCase())).length;
    const suspendus = programmes.filter((p) => (p.statut || "").toUpperCase() === "SUSPENDU").length;
    const totalAutorise = programmes.reduce((s, p) => s + n(p.volume_autorise ?? p.volume_autorise_l ?? p.volume_demande ?? 0), 0);
    const totalServi    = programmes.reduce((s, p) => s + n(p.volume_consomme ?? p.volume_consomme_l ?? 0), 0);
    const totalRestant  = Math.max(0, totalAutorise - totalServi);
    const demandesEnAttente = demandesTotales.filter((d) => (d.statut || "").toUpperCase() === "EN_ATTENTE").length;
    return { total: programmes.length, enCours, termines, suspendus, totalAutorise, totalServi, totalRestant, demandesEnAttente };
  }, [programmes, demandesTotales]);

  // Filtrage liste
  const programmesFiltres = useMemo(() => {
    return programmes.filter((p) => {
      const s = (p.statut || "").toUpperCase();
      if (filtreStatut !== "TOUS" && s !== filtreStatut) return false;
      if (recherche) {
        const q = recherche.toLowerCase();
        const inNumero = (p.numero_programme || "").toLowerCase().includes(q);
        const inClient = (p.client_nom || "").toLowerCase().includes(q);
        const inImmat  = (Array.isArray(p.transporteurs) ? p.transporteurs.map((t) => t.immatriculation || "").join(" ") : "").toLowerCase().includes(q);
        if (!inNumero && !inClient && !inImmat) return false;
      }
      return true;
    });
  }, [programmes, filtreStatut, recherche]);

  // Si un programme est sélectionné → fiche détaillée
  if (selected) {
    return (
      <FicheProgramme
        programme={selected}
        profil={profil}
        stationNom={stationNom}
        onRetour={() => setSelected(null)}
        onRefresh={(progMaj) => {
          setProgrammes((prev) => prev.map((p) => p.id === progMaj.id ? progMaj : p));
          setSelected(progMaj);
        }}
      />
    );
  }

  return (
    <div className="space-y-5">
      {/* En-tête */}
      <div className="bg-gradient-to-r from-indigo-700 via-blue-700 to-indigo-800 text-white rounded-2xl p-5 shadow-lg">
        <div className="flex items-center gap-3 mb-1">
          <span className="text-3xl">🎫</span>
          <div>
            <h2 className="text-xl font-black">Gestion des Programmes de Bons</h2>
            <p className="text-indigo-200 text-xs">Programmes actifs à la pompe · {stationNom}</p>
          </div>
        </div>
        <p className="text-indigo-200 text-xs mt-2">
          Consultez vos programmes, enregistrez les services, signalez les absences et soumettez des demandes au gérant.
        </p>
      </div>

      {/* Tableau de bord KPI */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <KpiCard icon="📑" label="Total programmes" value={kpi.total} color="blue" />
        <KpiCard icon="🟢" label="Actifs" value={kpi.enCours} color="green" />
        <KpiCard icon="⏸️" label="Suspendus" value={kpi.suspendus} color="orange" />
        <KpiCard icon="📤" label="Demandes en attente" value={kpi.demandesEnAttente} color={kpi.demandesEnAttente > 0 ? "red" : "gray"} />
      </div>
      <div className="grid grid-cols-3 gap-3">
        <KpiCard icon="📊" label="Volume autorisé" value={`${F(kpi.totalAutorise)} L`} color="blue" />
        <KpiCard icon="⛽" label="Volume servi" value={`${F(kpi.totalServi)} L`} color="orange" />
        <KpiCard icon="💧" label="Solde restant" value={`${F(kpi.totalRestant)} L`} color="green" />
      </div>

      {/* Filtres */}
      <div className="bg-white rounded-xl border p-3 flex flex-wrap gap-2 items-center shadow-sm">
        <input
          className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm flex-1 min-w-[150px] focus:outline-none focus:ring-2 focus:ring-indigo-400"
          placeholder="🔍 Référence, client, immatriculation…"
          value={recherche}
          onChange={(e) => setRecherche(e.target.value)}
        />
        <select
          className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm"
          value={filtreStatut}
          onChange={(e) => setFiltreStatut(e.target.value)}
        >
          <option value="TOUS">Tous statuts</option>
          <option value="ACTIF">🟢 Actif</option>
          <option value="VALIDE">✅ Validé</option>
          <option value="SUSPENDU">⏸️ Suspendu</option>
          <option value="EPUISE">🔴 Épuisé</option>
          <option value="EXPIRE">⌛ Expiré</option>
        </select>
        <button onClick={charger} className="px-3 py-1.5 rounded-lg border border-gray-200 text-xs text-gray-600 hover:bg-gray-50 font-semibold">
          🔄 Actualiser
        </button>
      </div>

      {/* Liste des programmes */}
      {loading && (
        <div className="text-center py-10 text-gray-400 text-sm">Chargement des programmes…</div>
      )}

      {!loading && programmesFiltres.length === 0 && (
        <div className="bg-gray-50 rounded-xl p-10 text-center text-gray-400">
          <div className="text-4xl mb-3">🎫</div>
          <div className="font-semibold">Aucun programme trouvé</div>
          <div className="text-sm mt-1">Aucun programme actif ou validé n'est attribué à votre station pour le moment.</div>
        </div>
      )}

      {!loading && programmesFiltres.map((prog) => {
        const synthese = calculerSyntheseProgramme(prog);
        const statut = (prog.statut || "").toUpperCase();
        const peutServir = statut === "ACTIF";
        const demandesEnAttente = demandesTotales.filter((d) => d.programme_id === prog.id && (d.statut || "").toUpperCase() === "EN_ATTENTE").length;

        return (
          <div
            key={prog.id}
            className={`bg-white rounded-xl border shadow-sm hover:shadow-md transition cursor-pointer overflow-hidden ${peutServir ? "border-green-200" : "border-gray-100"}`}
            onClick={() => setSelected(prog)}
          >
            <div className="p-4">
              <div className="flex items-start justify-between gap-2 mb-2">
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-black text-gray-900 text-sm">{prog.numero_programme}</span>
                    <StatutBadge statut={prog.statut} />
                    {demandesEnAttente > 0 && (
                      <span className="bg-purple-100 text-purple-700 text-xs font-bold px-2 py-0.5 rounded-full border border-purple-200">
                        📤 {demandesEnAttente} demande(s)
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-gray-500 mt-0.5">{prog.client_nom || prog.raison_sociale || "—"}</div>
                  {prog.date_debut && prog.date_fin && (
                    <div className="text-xs text-gray-400">{fmtDate(prog.date_debut)} → {fmtDate(prog.date_fin)}</div>
                  )}
                </div>
                <div className="text-right flex-shrink-0">
                  <div className="text-xs text-gray-500">Restant</div>
                  <div className={`font-black text-lg ${synthese.volume_restant <= 0 ? "text-red-600" : "text-green-600"}`}>
                    {F(synthese.volume_restant)} L
                  </div>
                </div>
              </div>

              {/* Jauge */}
              <div className="mb-1">
                <Jauge val={synthese.volume_consomme} total={synthese.volume_total} h="h-2" />
              </div>
              <div className="flex justify-between text-xs text-gray-400">
                <span>{F(synthese.volume_consomme)} L consommés</span>
                <span>{synthese.pourcentage_consomme}% · Total {F(synthese.volume_total)} L</span>
              </div>

              {/* Flotte mini */}
              {Array.isArray(prog.transporteurs) && prog.transporteurs.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1">
                  {prog.transporteurs.slice(0, 4).map((t, i) => (
                    <span key={i} className="text-xs bg-gray-100 text-gray-700 rounded-md px-2 py-0.5 font-mono">{t.immatriculation || "—"}</span>
                  ))}
                  {prog.transporteurs.length > 4 && (
                    <span className="text-xs bg-gray-100 text-gray-500 rounded-md px-2 py-0.5">+{prog.transporteurs.length - 4}</span>
                  )}
                </div>
              )}
            </div>

            {/* Footer action rapide */}
            {peutServir && (
              <div className="bg-green-50 border-t border-green-100 px-4 py-2 flex items-center justify-between">
                <span className="text-xs text-green-700 font-semibold">🟢 Prêt à distribuer</span>
                <span className="text-xs text-green-600">→ Appuyer pour ouvrir la fiche</span>
              </div>
            )}
          </div>
        );
      })}

      {/* Section demandes récentes */}
      {demandesTotales.length > 0 && (
        <div className="bg-white rounded-xl border shadow-sm p-4">
          <h3 className="font-bold text-gray-800 text-sm mb-3">📤 Mes dernières demandes de régularisation</h3>
          <div className="space-y-2">
            {demandesTotales.slice(0, 5).map((d) => {
              const typeCfg = TYPES_DEMANDE_REGULARISATION[d.type_demande] || {};
              const statutCfg = STATUTS_DEMANDE[(d.statut || "").toUpperCase()] || {};
              return (
                <div key={d.id} className="flex items-center justify-between gap-2 text-xs py-1 border-b border-gray-50 last:border-0">
                  <div>
                    <span className="font-semibold text-gray-800">{typeCfg.icon} {typeCfg.label || d.type_demande}</span>
                    <span className="text-gray-400 ml-2">{d.numero_programme}</span>
                  </div>
                  <span className={`px-2 py-0.5 rounded-full font-bold ${statutCfg.color || "bg-gray-100 text-gray-600"}`}>
                    {statutCfg.label || d.statut}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
