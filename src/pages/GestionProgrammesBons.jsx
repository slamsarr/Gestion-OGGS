import { useState, useEffect, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { n, F, fmtDate, todayISO } from "../lib/calcul";
import {
  listProgrammesBons,
  updateProgrammeBons,
  listConsommationsProgramme,
} from "../lib/api";
import {
  envoyerNotificationPlateforme,
  NOTIF_TYPES,
  getNotifications,
  getNbNonLues,
  marquerToutesLues,
  supprimerNotification,
  onNotifsChange,
} from "../lib/notifications-plateforme";
import {
  ouvrirWhatsApp,
  messageValidationProgramme,
  messageSuspensionProgramme,
  messageReactivationProgramme,
  messageClotureProgramme,
} from "../lib/notifications-client";
import InstructionProgrammeModal from "../components/InstructionProgrammeModal";
import SaisieConsommationBonModal from "../components/SaisieConsommationBonModal";
import GestionFlotteProgrammeModal from "../components/GestionFlotteProgrammeModal";

// ── Helpers ─────────────────────────────────────────────────────────────────
const STATUT_CONFIG = {
  EN_ATTENTE:    { label: "En attente",    color: "bg-yellow-100 text-yellow-800", icon: "⏳" },
  BROUILLON:     { label: "Brouillon",     color: "bg-gray-100 text-gray-700",     icon: "📝" },
  INFO_DEMANDEE: { label: "Info demandée", color: "bg-blue-100 text-blue-800",     icon: "🔵" },
  A_CORRIGER:    { label: "À corriger",    color: "bg-orange-100 text-orange-800", icon: "✏️" },
  VALIDE:        { label: "Validé",        color: "bg-teal-100 text-teal-800",     icon: "✅" },
  ACTIF:         { label: "Actif",         color: "bg-green-100 text-green-800",   icon: "🟢" },
  SUSPENDU:      { label: "Suspendu",      color: "bg-orange-100 text-orange-700", icon: "⏸️" },
  EPUISE:        { label: "Épuisé",        color: "bg-red-100 text-red-700",       icon: "🔴" },
  EXPIRE:        { label: "Expiré",        color: "bg-red-100 text-red-700",       icon: "⌛" },
  REFUSE:        { label: "Refusé",        color: "bg-red-100 text-red-800",       icon: "❌" },
  CLOTURE:       { label: "Clôturé",       color: "bg-gray-200 text-gray-600",     icon: "🔒" },
};

function StatutBadge({ statut }) {
  const cfg = STATUT_CONFIG[(statut || "").toUpperCase()] || {
    label: statut,
    color: "bg-gray-100 text-gray-700",
    icon: "•",
  };
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full ${cfg.color}`}>
      {cfg.icon} {cfg.label}
    </span>
  );
}

function Jauge({ val, total }) {
  const pct = total > 0 ? Math.min(100, (val / total) * 100) : 0;
  const couleur = pct > 90 ? "bg-red-500" : pct > 70 ? "bg-orange-400" : "bg-blue-500";
  return (
    <div className="h-1.5 rounded-full bg-gray-100 overflow-hidden">
      <div className={`h-full rounded-full transition-all ${couleur}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

// ── Panneau notifications ────────────────────────────────────────────────────
function PanneauNotifications({ onClose }) {
  const [notifs, setNotifs] = useState([]);

  useEffect(() => {
    setNotifs(getNotifications());
    return onNotifsChange(() => setNotifs(getNotifications()));
  }, []);

  return (
    <div className="absolute right-0 top-12 z-50 w-80 bg-white rounded-2xl shadow-2xl border border-gray-100 overflow-hidden">
      <div className="bg-gradient-to-r from-indigo-600 to-purple-600 text-white px-4 py-3 flex items-center justify-between">
        <span className="font-bold text-sm">🔔 Notifications</span>
        <div className="flex gap-2 items-center">
          <button
            onClick={() => { marquerToutesLues(); setNotifs(getNotifications()); }}
            className="text-xs text-indigo-200 hover:text-white"
          >
            Tout lire
          </button>
          <button onClick={onClose} className="text-white/70 hover:text-white ml-2 text-lg leading-none">×</button>
        </div>
      </div>
      <div className="max-h-80 overflow-y-auto divide-y divide-gray-50">
        {notifs.length === 0 && (
          <p className="text-gray-400 text-sm text-center py-8">Aucune notification</p>
        )}
        {notifs.map((notif) => (
          <div
            key={notif.id}
            className={`px-4 py-3 flex gap-3 hover:bg-gray-50 ${!notif.lu ? "bg-indigo-50/50" : ""}`}
          >
            <span className="text-lg flex-shrink-0">{notif.icone || "•"}</span>
            <div className="flex-1 min-w-0">
              <div className="flex items-start justify-between gap-2">
                <div className={`text-xs font-semibold ${!notif.lu ? "text-indigo-800" : "text-gray-800"}`}>
                  {notif.titre}
                </div>
                <button
                  onClick={() => { supprimerNotification(notif.id); setNotifs(getNotifications()); }}
                  className="text-gray-300 hover:text-red-400 text-xs flex-shrink-0"
                >
                  🗑
                </button>
              </div>
              <div className="text-xs text-gray-500 mt-0.5 line-clamp-2">{notif.message}</div>
              <div className="text-xs text-gray-400 mt-0.5">
                {notif.created_at ? new Date(notif.created_at).toLocaleString("fr-FR") : ""}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Carte programme ──────────────────────────────────────────────────────────
function CarteProgramme({ prog, role, onAction }) {
  const [ouvert, setOuvert] = useState(false);
  const [consommations, setConsommations] = useState([]);
  const [loadingConso, setLoadingConso] = useState(false);

  const statut = (prog.statut || "").toUpperCase();
  const autorise = n(prog.volume_autorise ?? prog.volume_autorise_l ?? prog.volume_total_accorde ?? 0);
  const consomme = n(prog.volume_consomme ?? prog.volume_consomme_l ?? 0);
  const restant = Math.max(0, autorise - consomme);
  const isGerant = ["admin", "gerant", "superviseur", "directeur"].includes(role);

  async function chargerConsos() {
    setLoadingConso(true);
    try {
      const rows = await listConsommationsProgramme(prog.id);
      setConsommations(rows);
    } finally {
      setLoadingConso(false);
    }
  }

  function toggleOuvert() {
    if (!ouvert) chargerConsos();
    setOuvert(!ouvert);
  }

  return (
    <div className={`bg-white rounded-2xl border shadow-sm overflow-hidden transition-all ${ouvert ? "shadow-md" : "hover:shadow-md"}`}>
      {/* Header carte */}
      <div className="px-5 py-4">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-mono font-bold text-gray-800 text-sm">
                {prog.numero_programme || prog.id?.slice(0, 8) || "—"}
              </span>
              <StatutBadge statut={statut} />
              {prog.mode_gestion && (
                <span className="text-xs bg-purple-50 text-purple-700 border border-purple-200 px-2 py-0.5 rounded-full">
                  {(prog.mode_gestion || "").toLowerCase().includes("global") ? "🔄 Global" : "🎯 Individuels"}
                </span>
              )}
            </div>
            <div className="text-sm font-semibold text-gray-700 mt-1 truncate">
              {prog.client_nom || prog.raison_sociale || "Client"}
            </div>
            {prog.client_code && (
              <div className="text-xs text-gray-400">{prog.client_code}</div>
            )}
            <div className="text-xs text-gray-500 mt-0.5">
              {prog.date_debut ? `Du ${fmtDate(prog.date_debut)}` : ""}
              {prog.date_fin ? ` au ${fmtDate(prog.date_fin)}` : ""}
            </div>
          </div>

          {/* Volume gauge */}
          <div className="text-right flex-shrink-0 min-w-[140px]">
            <div className="text-xs text-gray-500 mb-1">Consommé / Autorisé</div>
            <div className="text-sm font-bold text-gray-800">
              {F(consomme)} / {F(autorise)} L
            </div>
            <Jauge val={consomme} total={autorise} />
            <div className="text-xs text-gray-500 mt-0.5">
              Restant :{" "}
              <span className={`font-semibold ${restant < autorise * 0.1 ? "text-red-600" : "text-green-600"}`}>
                {F(restant)} L
              </span>
            </div>
          </div>
        </div>

        {/* Boutons actions */}
        <div className="mt-3 flex gap-2 flex-wrap items-center">
          {isGerant && ["EN_ATTENTE", "INFO_DEMANDEE", "A_CORRIGER", "BROUILLON"].includes(statut) && (
            <button
              onClick={() => onAction("instruction", prog)}
              className="text-xs px-3 py-1.5 rounded-lg bg-blue-600 text-white font-semibold hover:bg-blue-700 transition"
            >
              📋 Instruire / Valider
            </button>
          )}
          {isGerant && statut === "VALIDE" && (
            <button
              onClick={() => onAction("activer", prog)}
              className="text-xs px-3 py-1.5 rounded-lg bg-green-600 text-white font-semibold hover:bg-green-700 transition"
            >
              ▶️ Activer
            </button>
          )}
          {isGerant && ["ACTIF", "SUSPENDU"].includes(statut) && (
            <>
              <button
                onClick={() => onAction("consommation", prog)}
                className="text-xs px-3 py-1.5 rounded-lg bg-blue-600 text-white font-semibold hover:bg-blue-700 transition"
              >
                ⛽ Saisir consommation
              </button>
              <button
                onClick={() => onAction("flotte", prog)}
                className="text-xs px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-semibold hover:bg-emerald-700 transition"
              >
                🚗 Gérer flotte
              </button>
            </>
          )}
          {isGerant && statut === "ACTIF" && (
            <>
              <button
                onClick={() => onAction("suspendre", prog)}
                className="text-xs px-3 py-1.5 rounded-lg bg-orange-500 text-white font-semibold hover:bg-orange-600 transition"
              >
                ⏸ Suspendre
              </button>
              <button
                onClick={() => onAction("cloturer", prog)}
                className="text-xs px-3 py-1.5 rounded-lg border border-red-300 text-red-600 font-semibold hover:bg-red-50 transition"
              >
                🔴 Clôturer
              </button>
            </>
          )}
          {isGerant && statut === "SUSPENDU" && (
            <>
              <button
                onClick={() => onAction("reactiver", prog)}
                className="text-xs px-3 py-1.5 rounded-lg bg-green-600 text-white font-semibold hover:bg-green-700 transition"
              >
                ▶️ Réactiver
              </button>
              <button
                onClick={() => onAction("cloturer", prog)}
                className="text-xs px-3 py-1.5 rounded-lg border border-red-300 text-red-600 font-semibold hover:bg-red-50 transition"
              >
                🔴 Clôturer
              </button>
            </>
          )}
          {/* Nb véhicules */}
          {Array.isArray(prog.transporteurs) && prog.transporteurs.length > 0 && (
            <span className="text-xs text-gray-400 ml-1">
              🚗 {prog.transporteurs.length} véhicule(s)
            </span>
          )}
          {/* Bouton demande pour client_pro */}
          {role === "client_pro" && (
            <button
              onClick={() => navigate("/clients-pro")}
              className="text-xs px-3 py-1.5 rounded-lg bg-purple-600 text-white font-semibold hover:bg-purple-700 transition"
            >
              ➕ Faire une demande
            </button>
          )}
          <button
            onClick={toggleOuvert}
            className="ml-auto text-xs text-gray-500 hover:text-gray-800 flex items-center gap-1 border border-gray-200 rounded-lg px-2 py-1"
          >
            {ouvert ? "▲ Réduire" : "▼ Détails"}
          </button>
        </div>
      </div>

      {/* Détails expandables */}
      {ouvert && (
        <div className="border-t bg-gray-50 px-5 py-4 space-y-5">
          {/* Flotte */}
          {Array.isArray(prog.transporteurs) && prog.transporteurs.length > 0 && (
            <div>
              <div className="text-xs font-bold text-gray-600 mb-2 uppercase tracking-wide">
                🚗 Flotte ({prog.transporteurs.length} véhicule(s))
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-gray-500 border-b">
                      <th className="pb-1 pr-3">Immat.</th>
                      <th className="pb-1 pr-3">Chauffeur</th>
                      <th className="pb-1 pr-3 text-right">Quota</th>
                      <th className="pb-1 pr-3 text-right">Consommé</th>
                      <th className="pb-1 pr-3 text-right">Restant</th>
                      <th className="pb-1 text-center">Statut</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {prog.transporteurs.map((t) => {
                      const tAuto = n(t.volume_autorise ?? t.volume_alloue_l ?? 0);
                      const tConso = n(t.volume_consomme ?? t.volume_consomme_l ?? 0);
                      const tRest = Math.max(0, tAuto - tConso);
                      return (
                        <tr key={t.id || t.immatriculation} className="hover:bg-white">
                          <td className="py-1.5 pr-3 font-mono font-semibold">{t.immatriculation}</td>
                          <td className="py-1.5 pr-3 text-gray-600">{t.nom_prenom || "—"}</td>
                          <td className="py-1.5 pr-3 text-right">{tAuto > 0 ? F(tAuto) + " L" : "Global"}</td>
                          <td className="py-1.5 pr-3 text-right text-red-600">{F(tConso)} L</td>
                          <td className="py-1.5 pr-3 text-right text-green-600">{tAuto > 0 ? F(tRest) + " L" : "—"}</td>
                          <td className="py-1.5 text-center">
                            <span className={`text-xs px-1.5 py-0.5 rounded-full ${
                              t.actif !== false ? "bg-green-100 text-green-700" : "bg-orange-100 text-orange-700"
                            }`}>
                              {t.actif !== false ? "Actif" : "Suspendu"}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Historique consommations */}
          <div>
            <div className="text-xs font-bold text-gray-600 mb-2 uppercase tracking-wide">
              ⛽ Historique distributions
            </div>
            {loadingConso ? (
              <div className="text-xs text-gray-400 text-center py-4">Chargement…</div>
            ) : consommations.length === 0 ? (
              <div className="text-xs text-gray-400 text-center py-4">Aucune distribution enregistrée</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-gray-500 border-b">
                      <th className="pb-1 pr-3">Date</th>
                      <th className="pb-1 pr-3">Véhicule</th>
                      <th className="pb-1 pr-3">Pompiste</th>
                      <th className="pb-1 pr-3 text-right">Distribué</th>
                      <th className="pb-1 pr-3">N° Bon</th>
                      <th className="pb-1 text-right">Solde après</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {consommations.slice(0, 20).map((c) => (
                      <tr key={c.id} className="hover:bg-white">
                        <td className="py-1.5 pr-3 text-gray-600">{fmtDate(c.date || c.created_at)}</td>
                        <td className="py-1.5 pr-3 font-mono">{c.immatriculation || c.transporteur_nom || "—"}</td>
                        <td className="py-1.5 pr-3 text-gray-600">{c.pompiste_nom || "—"}</td>
                        <td className="py-1.5 pr-3 text-right font-semibold">{F(n(c.volume_litres))} L</td>
                        <td className="py-1.5 pr-3 text-gray-500">{c.numero_bon || c.bon_numero || "—"}</td>
                        <td className="py-1.5 text-right text-green-600">
                          {c.solde_apres_l != null || c.solde_apres != null
                            ? F(n(c.solde_apres_l ?? c.solde_apres)) + " L"
                            : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Historique décisions */}
          {(() => {
            const hist = prog.historique_validations || prog.historique_decisions;
            if (!Array.isArray(hist) || hist.length === 0) return null;
            return (
              <div>
                <div className="text-xs font-bold text-gray-600 mb-2 uppercase tracking-wide">
                  📋 Historique décisions
                </div>
                <div className="space-y-1.5">
                  {[...hist].reverse().map((h, i) => (
                    <div key={i} className="flex items-start gap-2 text-xs flex-wrap">
                      <span className="text-gray-400 flex-shrink-0">
                        {h.date ? new Date(h.date).toLocaleDateString("fr-FR") : "—"}
                      </span>
                      <span className="font-semibold text-gray-700 flex-shrink-0">
                        {h.auteur || "Système"}
                      </span>
                      <span className={`px-1.5 py-0.5 rounded text-xs flex-shrink-0 ${
                        (h.statut_nouveau || h.action || "").includes("ACTIF")
                          ? "bg-green-100 text-green-700"
                          : (h.statut_nouveau || h.action || "").includes("REFUSE")
                          ? "bg-red-100 text-red-700"
                          : (h.statut_nouveau || h.action || "").includes("SUSPENDU")
                          ? "bg-orange-100 text-orange-700"
                          : "bg-gray-100 text-gray-700"
                      }`}>
                        {h.action || h.statut_nouveau || "—"}
                      </span>
                      {h.motif && <span className="text-gray-500 italic">{h.motif}</span>}
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}
        </div>
      )}
    </div>
  );
}

// ── Page principale ──────────────────────────────────────────────────────────
export default function GestionProgrammesBons() {
  const { profil } = useAuth();
  const navigate = useNavigate();
  const role = profil?.role || "";
  const stationId = profil?.station_id || "st-hann";
  const stationNom = "Station STAR ENERGY";
  const isGerant = ["admin", "gerant", "superviseur", "directeur"].includes(role);
  const isComptable = role === "comptable";
  const isClientPro = role === "client_pro";

  const [programmes, setProgrammes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [recherche, setRecherche] = useState("");
  const [filtreStatut, setFiltreStatut] = useState("TOUS");
  const [filtreClient, setFiltreClient] = useState("");
  const [showNotifs, setShowNotifs] = useState(false);
  const [nbNonLues, setNbNonLues] = useState(0);

  // Modals
  const [modalInstruction, setModalInstruction] = useState(null);
  const [modalConsommation, setModalConsommation] = useState(null);
  const [modalFlotte, setModalFlotte] = useState(null);
  const [motifModal, setMotifModal] = useState(null); // { action, prog }
  const [motifInput, setMotifInput] = useState("");
  const [actionLoading, setActionLoading] = useState(false);
  const [flash, setFlash] = useState("");

  const charger = useCallback(async () => {
    setLoading(true);
    try {
      // Sécurité : client_pro sans client_code ne charge rien
      if (role === "client_pro" && !profil?.client_code) {
        setProgrammes([]);
        setLoading(false);
        return;
      }
      // Si l'utilisateur est admin, superviseur ou directeur (DIRECTION), il a la visibilité réseau globale
      const isDirection = ["admin", "superviseur", "directeur"].includes(role);
      const filter =
        role === "client_pro"
          ? { client_code: profil?.client_code }
          : isDirection
          ? {} // Visibilité réseau complète pour la direction
          : { station_id: stationId || "st-hann" };
      const rows = await listProgrammesBons(filter);
      setProgrammes(rows);
    } finally {
      setLoading(false);
    }
  }, [role, stationId, profil]);

  useEffect(() => {
    charger();
  }, [charger]);

  useEffect(() => {
    setNbNonLues(getNbNonLues());
    return onNotifsChange(() => setNbNonLues(getNbNonLues()));
  }, []);

  function showFlash(msg) {
    setFlash(msg);
    setTimeout(() => setFlash(""), 3500);
  }

  // KPIs
  const kpi = {
    total: programmes.length,
    enAttente: programmes.filter((p) =>
      ["EN_ATTENTE", "INFO_DEMANDEE", "A_CORRIGER"].includes((p.statut || "").toUpperCase())
    ).length,
    actifs: programmes.filter((p) => (p.statut || "").toUpperCase() === "ACTIF").length,
    litresAutorises: programmes.reduce(
      (s, p) => s + n(p.volume_autorise ?? p.volume_autorise_l ?? p.volume_total_accorde ?? 0),
      0
    ),
    litresConsome: programmes.reduce(
      (s, p) => s + n(p.volume_consomme ?? p.volume_consomme_l ?? 0),
      0
    ),
  };
  kpi.tauxGlobal =
    kpi.litresAutorises > 0
      ? Math.round((kpi.litresConsome / kpi.litresAutorises) * 100)
      : 0;

  // Filtres
  const programmesAffiches = programmes.filter((p) => {
    const s = (p.statut || "").toUpperCase();
    if (filtreStatut !== "TOUS" && s !== filtreStatut) return false;
    if (
      filtreClient &&
      !(p.client_nom || "").toLowerCase().includes(filtreClient.toLowerCase()) &&
      !(p.client_code || "").toLowerCase().includes(filtreClient.toLowerCase())
    )
      return false;
    if (recherche) {
      const q = recherche.toLowerCase();
      if (
        !(p.numero_programme || "").toLowerCase().includes(q) &&
        !(p.client_nom || "").toLowerCase().includes(q) &&
        !(p.client_code || "").toLowerCase().includes(q)
      )
        return false;
    }
    return true;
  });

  // Clients uniques pour filtre
  const clientsUniques = [
    ...new Set(
      programmes.map((p) => p.client_nom || p.client_code || "").filter(Boolean)
    ),
  ];

  // Actions
  async function handleAction(action, prog) {
    if (action === "instruction") { setModalInstruction(prog); return; }
    if (action === "consommation") { setModalConsommation(prog); return; }
    if (action === "flotte") { setModalFlotte(prog); return; }
    if (action === "suspendre" || action === "cloturer") {
      setMotifModal({ action, prog });
      setMotifInput("");
      return;
    }
    if (action === "activer") {
      setActionLoading(true);
      await updateProgrammeBons(prog.id, {
        statut: "ACTIF",
        action_log: "ACTIVATION_DIRECTE",
        auteur_id: profil?.id,
      });
      envoyerNotificationPlateforme({
        titre: "Programme activé",
        message: `Programme ${prog.numero_programme} → ACTIF`,
        type: NOTIF_TYPES.SUCCES,
        programme_id: prog.id,
        icone: "🟢",
      });
      const tel = prog.client_telephone || "";
      if (tel) {
        const msg = messageValidationProgramme({
          clientNom: prog.client_nom,
          programmeNumero: prog.numero_programme,
          volumeAutorise: n(prog.volume_autorise ?? prog.volume_total_accorde ?? 0),
          dateDebut: prog.date_debut || todayISO(),
          dateFin: prog.date_fin || "",
          stationNom,
          conditions: prog.conditions_particulieres || "",
        });
        ouvrirWhatsApp(tel, msg);
      }
      showFlash(`Programme ${prog.numero_programme} activé avec succès.`);
      setActionLoading(false);
      charger();
      return;
    }
    if (action === "reactiver") {
      setActionLoading(true);
      const restant = n(prog.volume_restant ?? prog.volume_restant_l ?? 0);
      await updateProgrammeBons(prog.id, {
        statut: "ACTIF",
        action_log: "REACTIVATION",
        auteur_id: profil?.id,
      });
      envoyerNotificationPlateforme({
        titre: "Programme réactivé",
        message: `Programme ${prog.numero_programme} → ACTIF · Solde : ${F(restant)} L`,
        type: NOTIF_TYPES.SUCCES,
        programme_id: prog.id,
        icone: "▶️",
      });
      const tel = prog.client_telephone || "";
      if (tel) {
        const msg = messageReactivationProgramme({
          clientNom: prog.client_nom,
          programmeNumero: prog.numero_programme,
          soldeRestant: restant,
          stationNom,
        });
        ouvrirWhatsApp(tel, msg);
      }
      showFlash(`Programme ${prog.numero_programme} réactivé.`);
      setActionLoading(false);
      charger();
    }
  }

  async function confirmerMotif() {
    if (!motifModal) return;
    const { action, prog } = motifModal;
    setActionLoading(true);
    try {
      if (action === "suspendre") {
        await updateProgrammeBons(prog.id, {
          statut: "SUSPENDU",
          motif_action: motifInput,
          action_log: "SUSPENSION",
          auteur_id: profil?.id,
        });
        envoyerNotificationPlateforme({
          titre: "Programme suspendu",
          message: `${prog.numero_programme} · ${motifInput || "Suspension décidée par le gérant"}`,
          type: NOTIF_TYPES.ALERTE,
          programme_id: prog.id,
          icone: "⏸️",
        });
        const tel = prog.client_telephone || "";
        if (tel) {
          const msg = messageSuspensionProgramme({
            clientNom: prog.client_nom,
            programmeNumero: prog.numero_programme,
            motif: motifInput,
            stationNom,
          });
          ouvrirWhatsApp(tel, msg);
        }
        showFlash(`Programme ${prog.numero_programme} suspendu.`);
      } else if (action === "cloturer") {
        const vTotal = n(prog.volume_autorise ?? prog.volume_total_accorde ?? 0);
        const vConso = n(prog.volume_consomme ?? prog.volume_consomme_l ?? 0);
        await updateProgrammeBons(prog.id, {
          statut: "CLOTURE",
          motif_action: motifInput,
          action_log: "CLOTURE",
          auteur_id: profil?.id,
        });
        envoyerNotificationPlateforme({
          titre: "Programme clôturé",
          message: `${prog.numero_programme} · Consommé : ${F(vConso)} / ${F(vTotal)} L`,
          type: NOTIF_TYPES.INFO,
          programme_id: prog.id,
          icone: "🔒",
        });
        const tel = prog.client_telephone || "";
        if (tel) {
          const msg = messageClotureProgramme({
            clientNom: prog.client_nom,
            programmeNumero: prog.numero_programme,
            volumeTotal: vTotal,
            volumeConsomme: vConso,
            stationNom,
            motif: motifInput,
          });
          ouvrirWhatsApp(tel, msg);
        }
        showFlash(`Programme ${prog.numero_programme} clôturé.`);
      }
    } finally {
      setMotifModal(null);
      setMotifInput("");
      setActionLoading(false);
      charger();
    }
  }

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Topbar */}
      <div className="bg-white border-b sticky top-0 z-30">
        <div className="max-w-7xl mx-auto px-4 py-3 flex items-center gap-3">
          <button
            onClick={() => navigate(-1)}
            className="text-gray-500 hover:text-gray-800 text-sm flex items-center gap-1 border border-gray-200 rounded-lg px-3 py-1.5"
          >
            ← Retour
          </button>
          <div className="flex-1">
            <h1 className="font-bold text-gray-900 text-base">
              📑 Gestion des Programmes de Bons
            </h1>
            <p className="text-xs text-gray-500">
              Suivi complet · Validation · Consommations partielles · Flotte
            </p>
          </div>
          {/* Cloche notifs */}
          <div className="relative">
            <button
              onClick={() => setShowNotifs((v) => !v)}
              className="relative p-2 rounded-xl hover:bg-gray-100 text-gray-600 transition"
            >
              🔔
              {nbNonLues > 0 && (
                <span className="absolute -top-1 -right-1 bg-red-500 text-white text-xs rounded-full w-4 h-4 flex items-center justify-center font-bold">
                  {nbNonLues > 9 ? "9+" : nbNonLues}
                </span>
              )}
            </button>
            {showNotifs && <PanneauNotifications onClose={() => setShowNotifs(false)} />}
          </div>
        </div>
      </div>

      <div className="max-w-7xl mx-auto px-4 py-6 space-y-6">
        {/* Flash message */}
        {flash && (
          <div className="bg-green-50 border border-green-200 text-green-800 rounded-xl px-4 py-3 text-sm font-medium">
            ✅ {flash}
          </div>
        )}

        {/* Bandeau rôle lecture seule */}
        {isComptable && (
          <div className="bg-blue-50 border border-blue-200 text-blue-800 rounded-xl px-4 py-3 text-sm flex items-center gap-2">
            👁️ <span>Mode <strong>lecture seule</strong> — Comptable. Vous consultez les programmes de la station sans pouvoir les modifier.</span>
          </div>
        )}
        {isClientPro && !profil?.client_code && (
          <div className="bg-orange-50 border border-orange-200 text-orange-800 rounded-xl px-4 py-3 text-sm flex items-center gap-2">
            ⚠️ <span>Votre compte n'est pas encore lié à un code client. <button onClick={() => navigate("/clients-pro")} className="underline font-semibold">Contactez votre gérant</button>.</span>
          </div>
        )}

        {/* KPI bar */}
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          {[
            { label: "Total",              value: kpi.total,                      icon: "📑", color: "blue"    },
            { label: "En attente",         value: kpi.enAttente,                  icon: "⏳", color: kpi.enAttente > 0 ? "yellow" : "gray" },
            { label: "Actifs",             value: kpi.actifs,                     icon: "🟢", color: "green"   },
            { label: "Volume autorisé",    value: `${F(kpi.litresAutorises)} L`,  icon: "📊", color: "purple"  },
            { label: "Volume consommé",    value: `${F(kpi.litresConsome)} L`,    icon: "⛽", color: "blue"    },
            { label: "Taux consommation",  value: `${kpi.tauxGlobal}%`,           icon: "📈", color: kpi.tauxGlobal > 90 ? "red" : "emerald" },
          ].map((k) => (
            <div key={k.label} className="bg-white rounded-xl border p-3 text-center shadow-sm">
              <div className="text-xl mb-1">{k.icon}</div>
              <div className="text-lg font-bold text-gray-800">{k.value}</div>
              <div className="text-xs text-gray-500">{k.label}</div>
            </div>
          ))}
        </div>

        {/* Filtres */}
        <div className="bg-white rounded-xl border p-4 flex flex-wrap gap-3 items-center shadow-sm">
          <input
            className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm flex-1 min-w-[150px] focus:outline-none focus:ring-2 focus:ring-blue-400"
            placeholder="🔍 Rechercher par N°, client…"
            value={recherche}
            onChange={(e) => setRecherche(e.target.value)}
          />
          <select
            className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm"
            value={filtreStatut}
            onChange={(e) => setFiltreStatut(e.target.value)}
          >
            <option value="TOUS">Tous statuts</option>
            {Object.entries(STATUT_CONFIG).map(([k, v]) => (
              <option key={k} value={k}>
                {v.icon} {v.label}
              </option>
            ))}
          </select>
          {clientsUniques.length > 1 && (
            <select
              className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm"
              value={filtreClient}
              onChange={(e) => setFiltreClient(e.target.value)}
            >
              <option value="">Tous les clients</option>
              {clientsUniques.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          )}
          <button
            onClick={charger}
            disabled={loading}
            className="text-xs px-3 py-1.5 border border-gray-300 rounded-lg text-gray-600 hover:bg-gray-50 transition disabled:opacity-50"
          >
            {loading ? "⏳" : "🔄"} Actualiser
          </button>
          <span className="text-xs text-gray-400">
            {programmesAffiches.length} / {programmes.length} programme(s)
          </span>
        </div>

        {/* Liste programmes */}
        {loading ? (
          <div className="text-center py-16 text-gray-400 text-sm">
            ⏳ Chargement des programmes…
          </div>
        ) : programmesAffiches.length === 0 ? (
          <div className="text-center py-16 text-gray-400 text-sm bg-white rounded-2xl border">
            <div className="text-4xl mb-3">📑</div>
            <div>Aucun programme ne correspond aux filtres.</div>
            {filtreStatut !== "TOUS" && (
              <button
                onClick={() => setFiltreStatut("TOUS")}
                className="mt-3 text-xs text-blue-500 hover:underline"
              >
                Effacer le filtre statut
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {programmesAffiches.map((prog) => (
              <CarteProgramme
                key={prog.id}
                prog={prog}
                role={role}
                onAction={handleAction}
              />
            ))}
          </div>
        )}
      </div>

      {/* ── Modals ── */}

      {/* Modal instruction / validation gérant */}
      {modalInstruction && (
        <InstructionProgrammeModal
          programme={modalInstruction}
          gerantNom={profil?.nom_complet || "Gérant"}
          onClose={() => setModalInstruction(null)}
          onDecision={async (dec) => {
            await charger();
            setModalInstruction(null);
            showFlash(`Décision enregistrée pour ${dec?.numero_programme || "le programme"}.`);
            const tel = dec?.client_telephone || "";
            if (tel && (dec?.statut || "").toUpperCase() === "ACTIF") {
              const msg = messageValidationProgramme({
                clientNom: dec.client_nom,
                programmeNumero: dec.numero_programme,
                volumeAutorise: n(dec.volume_total_accorde ?? dec.volume_autorise ?? 0),
                stationNom,
                conditions: dec.conditions_particulieres || "",
              });
              ouvrirWhatsApp(tel, msg);
            }
          }}
          onInstruction={async () => {
            await charger();
            setModalInstruction(null);
          }}
        />
      )}

      {/* Modal saisie consommation */}
      {modalConsommation && (
        <SaisieConsommationBonModal
          programme={modalConsommation}
          stationNom={stationNom}
          pompiste={profil}
          onClose={() => setModalConsommation(null)}
          onDone={() => {
            charger();
            setModalConsommation(null);
            showFlash("Consommation enregistrée.");
          }}
        />
      )}

      {/* Modal gestion flotte */}
      {modalFlotte && (
        <GestionFlotteProgrammeModal
          programme={modalFlotte}
          stationNom={stationNom}
          onClose={() => setModalFlotte(null)}
          onDone={() => {
            charger();
            setModalFlotte(null);
            showFlash("Flotte mise à jour.");
          }}
        />
      )}

      {/* Modal motif suspension / clôture */}
      {motifModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6">
            <div className="text-base font-bold text-gray-800 mb-1">
              {motifModal.action === "suspendre"
                ? "⏸ Suspendre le programme"
                : "🔴 Clôturer le programme"}
            </div>
            <div className="text-xs text-gray-500 mb-4">
              Programme : <strong>{motifModal.prog.numero_programme}</strong>
            </div>
            {motifModal.action === "cloturer" && (
              <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-xs text-red-700 mb-4">
                ⚠️ La clôture est <strong>définitive</strong>. Les distributions seront bloquées et le programme ne pourra plus être réactivé.
              </div>
            )}
            {motifModal.action === "suspendre" && (
              <div className="bg-orange-50 border border-orange-200 rounded-lg p-3 text-xs text-orange-700 mb-4">
                ℹ️ La suspension est temporaire. Vous pourrez réactiver le programme ultérieurement.
              </div>
            )}
            <label className="block text-xs font-semibold text-gray-600 mb-1">
              Motif (optionnel)
            </label>
            <textarea
              rows={3}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-orange-400"
              placeholder="Saisir un motif pour le client…"
              value={motifInput}
              onChange={(e) => setMotifInput(e.target.value)}
              autoFocus
            />
            <div className="flex gap-3 justify-end mt-4">
              <button
                onClick={() => setMotifModal(null)}
                className="px-4 py-2 text-sm border rounded-lg text-gray-700 hover:bg-gray-100 transition"
              >
                Annuler
              </button>
              <button
                onClick={confirmerMotif}
                disabled={actionLoading}
                className={`px-5 py-2 text-sm font-semibold rounded-lg text-white disabled:opacity-50 transition ${
                  motifModal.action === "suspendre"
                    ? "bg-orange-500 hover:bg-orange-600"
                    : "bg-red-600 hover:bg-red-700"
                }`}
              >
                {actionLoading
                  ? "⏳…"
                  : motifModal.action === "suspendre"
                  ? "⏸ Confirmer suspension"
                  : "🔴 Confirmer clôture"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
