/**
 * Système de notifications in-app persistant pour FuelOS
 * Stockage localStorage + dispatch CustomEvent pour mise à jour réactive
 */

const STORAGE_KEY = "fuelos_notifications";
const MAX_NOTIFS = 100;

export const NOTIF_TYPES = {
  INFO: "INFO",
  SUCCES: "SUCCES",
  ALERTE: "ALERTE",
  URGENT: "URGENT",
};

function charger() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
  } catch {
    return [];
  }
}

function sauvegarder(notifs) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(notifs.slice(0, MAX_NOTIFS)));
  } catch {
    // ignore storage errors
  }
}

function dispatch() {
  window.dispatchEvent(new CustomEvent("fuelos_notif_update"));
}

/**
 * Envoyer une notification in-app
 * @param {object} opts
 * @param {string} opts.titre - Titre de la notification
 * @param {string} opts.message - Corps du message
 * @param {string} opts.type - INFO | SUCCES | ALERTE | URGENT
 * @param {string} [opts.lien] - Lien optionnel (route)
 * @param {string} [opts.destinataire] - Rôle ou ID destinataire (filtrage)
 * @param {string} [opts.programme_id] - ID programme lié
 * @param {string} [opts.icone] - Emoji ou code icône
 */
export function envoyerNotificationPlateforme({
  titre = "Notification",
  message = "",
  type = NOTIF_TYPES.INFO,
  lien = null,
  destinataire = null,
  programme_id = null,
  icone = null,
} = {}) {
  const notifs = charger();
  const nouvelle = {
    id: `notif-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    titre,
    message,
    type,
    lien,
    destinataire,
    programme_id,
    icone: icone || iconePourType(type),
    lu: false,
    created_at: new Date().toISOString(),
  };
  notifs.unshift(nouvelle);
  sauvegarder(notifs);
  dispatch();
  return nouvelle;
}

function iconePourType(type) {
  if (type === NOTIF_TYPES.SUCCES) return "✅";
  if (type === NOTIF_TYPES.ALERTE) return "⚠️";
  if (type === NOTIF_TYPES.URGENT) return "🚨";
  return "ℹ️";
}

/** Récupérer toutes les notifications (optionnel: filtrer par destinataire) */
export function getNotifications(destinataire = null) {
  const all = charger();
  if (!destinataire) return all;
  return all.filter(
    (n) => !n.destinataire || n.destinataire === destinataire
  );
}

/** Nombre de notifications non lues */
export function getNbNonLues(destinataire = null) {
  return getNotifications(destinataire).filter((n) => !n.lu).length;
}

/** Marquer une notification comme lue */
export function marquerLu(id) {
  const notifs = charger();
  const idx = notifs.findIndex((n) => n.id === id);
  if (idx !== -1) {
    notifs[idx] = { ...notifs[idx], lu: true };
    sauvegarder(notifs);
    dispatch();
  }
}

/** Marquer toutes les notifications comme lues */
export function marquerToutesLues(destinataire = null) {
  let notifs = charger();
  notifs = notifs.map((n) => {
    if (!destinataire || !n.destinataire || n.destinataire === destinataire) {
      return { ...n, lu: true };
    }
    return n;
  });
  sauvegarder(notifs);
  dispatch();
}

/** Supprimer une notification */
export function supprimerNotification(id) {
  const notifs = charger().filter((n) => n.id !== id);
  sauvegarder(notifs);
  dispatch();
}

/** Vider toutes les notifications */
export function clearNotifications() {
  sauvegarder([]);
  dispatch();
}

/** Hook-like listener : appeler dans useEffect(() => { ... return unsubscribe(); }, []) */
export function onNotifsChange(callback) {
  window.addEventListener("fuelos_notif_update", callback);
  return () => window.removeEventListener("fuelos_notif_update", callback);
}
