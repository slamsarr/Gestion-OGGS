import { F, fmtDate, n, todayISO } from "./calcul";

/**
 * Nettoie et formate un numéro de téléphone pour WhatsApp (ex: Sénégal +221)
 */
export function formaterTelephoneWhatsApp(rawPhone) {
  if (!rawPhone) return "";
  // Enlever tous les caractères non numériques sauf éventuellement le +
  let cleaned = rawPhone.toString().trim().replace(/[^\d+]/g, "");
  if (cleaned.startsWith("+")) cleaned = cleaned.slice(1);
  if (cleaned.startsWith("00")) cleaned = cleaned.slice(2);

  // Si numéro sénégalais à 9 chiffres commençant par 7 ou 33 (ex: 77 123 45 67)
  if (/^(7[05678]|33)\d{7}$/.test(cleaned)) {
    return `221${cleaned}`;
  }
  // Si déjà 221 suivi de 9 chiffres
  if (/^221(7[05678]|33)\d{7}$/.test(cleaned)) {
    return cleaned;
  }
  return cleaned;
}

/**
 * Ouvre WhatsApp avec un message pré-rempli
 */
export function ouvrirWhatsApp(telephone, message) {
  const phoneClean = formaterTelephoneWhatsApp(telephone);
  const textEncoded = encodeURIComponent(message || "");
  const url = phoneClean
    ? `https://wa.me/${phoneClean}?text=${textEncoded}`
    : `https://wa.me/?text=${textEncoded}`;
  window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * Ouvre le client de messagerie par défaut (mailto:)
 */
export function ouvrirEmail(email, sujet, corps) {
  const mailClean = (email || "").trim();
  const subjectEncoded = encodeURIComponent(sujet || "");
  const bodyEncoded = encodeURIComponent(corps || "");
  const url = `mailto:${mailClean}?subject=${subjectEncoded}&body=${bodyEncoded}`;
  window.location.href = url;
}

/**
 * Prépare le message pour une distribution de carburant par un transporteur
 */
export function messageDistributionTransporteur({
  clientNom = "Client Partenaire",
  stationNom = "Station STAR ENERGY",
  bonNumero = "—",
  date = todayISO(),
  produit = "GASOIL",
  volumeLitres = 0,
  montant = 0,
  transporteurNom = "",
  immatriculation = "",
  programmeNumero = "",
  volumeRestant = null,
  pompisteNom = "",
}) {
  const volTxt = n(volumeLitres) > 0 ? `${F(volumeLitres)} Litres` : "—";
  const mtTxt = n(montant) > 0 ? `${F(montant)} FCFA` : "—";
  const chauffeurTxt = transporteurNom || immatriculation ? `${transporteurNom} ${immatriculation ? `(${immatriculation})` : ""}`.trim() : "Transporteur autorisé";

  let msg = `⛽ *AVIS DE DISTRIBUTION CARBURANT*\n`;
  msg += `📍 *Station :* ${stationNom}\n`;
  msg += `🏢 *Client :* ${clientNom}\n`;
  msg += `📅 *Date :* ${fmtDate(date)}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `🚗 *Chauffeur / Véhicule :* ${chauffeurTxt}\n`;
  msg += `📝 *N° Bon :* ${bonNumero}\n`;
  msg += `🛢️ *Produit :* ${produit}\n`;
  msg += `📊 *Volume distribué :* ${volTxt}\n`;
  msg += `💰 *Montant :* ${mtTxt}\n`;

  if (programmeNumero) {
    msg += `📑 *Programme Bons :* ${programmeNumero}\n`;
  }
  if (volumeRestant != null) {
    msg += `📉 *Solde restant programme :* ${F(volumeRestant)} Litres\n`;
  }
  if (pompisteNom) {
    msg += `👤 *Servi par :* ${pompisteNom}\n`;
  }

  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `✓ Opération enregistrée et certifiée par le système FuelOS.\n`;
  msg += `_Merci pour votre confiance._`;
  return msg;
}

/**
 * Prépare le message pour l'envoi d'une Facture Officielle
 */
export function messageFactureOfficielle({
  facture,
  clientNom = "",
  stationNom = "STAR ENERGY HANN MARISTE",
}) {
  const f = facture || {};
  const numero = f.numero_facture || "—";
  const dateEmission = fmtDate(f.date_emission || todayISO());
  const dateEcheance = fmtDate(f.date_echeance || f.date_emission || todayISO());
  const totalTTC = F(f.montant_ttc || 0);
  const totalHT = F(f.montant_ht || 0);
  const totalTVA = F(f.montant_tva || 0);
  const nbBons = (f.lignes || []).length;
  const enLettres = f.total_en_lettres || "";

  let msg = `📑 *FACTURE OFFICIELLE CONFORME OHADA*\n`;
  msg += `📍 *Émetteur :* ${f.station_nom || stationNom}\n`;
  msg += `🏢 *Client (Doit) :* ${f.client_nom || clientNom}\n`;
  msg += `🔢 *Facture N° :* ${numero}\n`;
  msg += `📅 *Date d'émission :* ${dateEmission}\n`;
  msg += `⏳ *Échéance :* ${dateEcheance}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `📋 *Objet :* ${f.objet || "Règlement des consommations de carburant sur bons"}\n`;
  msg += `🎫 *Bons inclus :* ${nbBons} bon(s) de livraison\n`;
  msg += `💵 *Montant HT :* ${totalHT} FCFA\n`;
  msg += `🏛️ *TVA (18%) :* ${totalTVA} FCFA\n`;
  msg += `👉 *TOTAL NET À PAYER (TTC) :* *${totalTTC} FCFA*\n`;

  if (enLettres) {
    msg += `\n💬 *Arrêtée à la somme de :*\n_${enLettres}_\n`;
  }

  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `🔐 *Certification :* QR Code fiscal DGID & SHA-256 inclus dans le document.\n`;
  msg += `✓ Document original certifié disponible au service comptabilité.\n`;
  msg += `_Pour tout règlement : Virement ou chèque à l'ordre de la station._`;
  return msg;
}

/**
 * Prépare le sujet et le corps d'un email de facture
 */
export function emailFactureOfficielle({
  facture,
  clientNom = "",
  stationNom = "STAR ENERGY",
}) {
  const f = facture || {};
  const sujet = `Facture Officielle N° ${f.numero_facture} - ${f.client_nom || clientNom} - ${f.station_nom || stationNom}`;
  const corps = `Bonjour,\n\nVeuillez trouver ci-dessous les détails de votre Facture Officielle conforme OHADA émise par ${f.station_nom || stationNom} :\n\n` +
    `• Facture N° : ${f.numero_facture}\n` +
    `• Date d'émission : ${fmtDate(f.date_emission)}\n` +
    `• Date d'échéance : ${fmtDate(f.date_echeance || f.date_emission)}\n` +
    `• Nombre de bons de carburant inclus : ${(f.lignes || []).length}\n` +
    `• Montant Hors Taxes (HT) : ${F(f.montant_ht)} FCFA\n` +
    `• TVA (18%) : ${F(f.montant_tva)} FCFA\n` +
    `• TOTAL NET À PAYER (TTC) : ${F(f.montant_ttc)} FCFA\n` +
    (f.total_en_lettres ? `• Arrêtée à la somme de : ${f.total_en_lettres}\n` : "") +
    `\nCe document comporte la signature électronique et le QR Code de certification fiscale DGID.\n\n` +
    `Cordialement,\nService Comptabilité & Gestion B2B\n${f.station_nom || stationNom}`;
  return { sujet, corps };
}

/**
 * Message WhatsApp — Validation d'un programme de bons acceptée
 */
export function messageValidationProgramme({
  clientNom = "Client Partenaire",
  programmeNumero = "—",
  volumeAutorise = 0,
  dateDebut = "",
  dateFin = "",
  stationNom = "Station STAR ENERGY",
  conditions = "",
}) {
  let msg = `✅ *PROGRAMME DE BONS VALIDÉ*\n`;
  msg += `📍 *Station :* ${stationNom}\n`;
  msg += `🏢 *Client :* ${clientNom}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `📑 *Programme N° :* ${programmeNumero}\n`;
  msg += `📊 *Volume autorisé :* ${volumeAutorise.toLocaleString("fr-FR")} Litres\n`;
  if (dateDebut) msg += `📅 *Période :* du ${dateDebut} au ${dateFin || "—"}\n`;
  if (conditions) msg += `📌 *Conditions :* ${conditions}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `🎉 Votre programme est maintenant *ACTIF*. Vos véhicules peuvent se présenter à la station.\n`;
  msg += `_FuelOS — Gestion Carburant B2B_`;
  return msg;
}

/**
 * Message WhatsApp — Consommation partielle (retour volume)
 */
export function messageConsommationPartielle({
  clientNom = "Client Partenaire",
  transporteurNom = "",
  immatriculation = "",
  volumeAutorise = 0,
  volumeDistribue = 0,
  volumeRetour = 0,
  soldeRestant = 0,
  programmeNumero = "—",
  stationNom = "Station STAR ENERGY",
  pompiste = "",
  numeroBon = "",
  date = "",
}) {
  const isPartiel = volumeRetour > 0;
  let msg = `⛽ *${isPartiel ? "DISTRIBUTION PARTIELLE" : "DISTRIBUTION CARBURANT"}*\n`;
  msg += `📍 *Station :* ${stationNom}\n`;
  msg += `🏢 *Client :* ${clientNom}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `🚗 *Véhicule :* ${transporteurNom} ${immatriculation ? `(${immatriculation})` : ""}\n`;
  if (numeroBon) msg += `📝 *N° Bon :* ${numeroBon}\n`;
  if (date) msg += `📅 *Date :* ${date}\n`;
  msg += `📑 *Programme :* ${programmeNumero}\n`;
  msg += `🎯 *Volume autorisé :* ${volumeAutorise.toLocaleString("fr-FR")} L\n`;
  msg += `✅ *Volume distribué :* ${volumeDistribue.toLocaleString("fr-FR")} L\n`;
  if (isPartiel) {
    msg += `↩️ *Volume retourné au programme :* ${volumeRetour.toLocaleString("fr-FR")} L\n`;
  }
  msg += `📉 *Solde restant programme :* ${soldeRestant.toLocaleString("fr-FR")} L\n`;
  if (pompiste) msg += `👤 *Pompiste :* ${pompiste}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += isPartiel
    ? `⚠️ Distribution *partielle* enregistrée. Le solde non consommé reste disponible sur votre programme.\n`
    : `✓ Distribution complète enregistrée.\n`;
  msg += `_FuelOS — Gestion Carburant B2B_`;
  return msg;
}

/**
 * Message WhatsApp — Suspension d'un programme
 */
export function messageSuspensionProgramme({
  clientNom = "Client Partenaire",
  programmeNumero = "—",
  motif = "",
  stationNom = "Station STAR ENERGY",
}) {
  let msg = `⏸️ *PROGRAMME SUSPENDU*\n`;
  msg += `📍 *Station :* ${stationNom}\n`;
  msg += `🏢 *Client :* ${clientNom}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `📑 *Programme N° :* ${programmeNumero}\n`;
  if (motif) msg += `📌 *Motif :* ${motif}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `⚠️ Les distributions sont temporairement *bloquées* sur ce programme.\n`;
  msg += `Contactez la station pour plus d'informations.\n`;
  msg += `_FuelOS — Gestion Carburant B2B_`;
  return msg;
}

/**
 * Message WhatsApp — Réactivation d'un programme suspendu
 */
export function messageReactivationProgramme({
  clientNom = "Client Partenaire",
  programmeNumero = "—",
  soldeRestant = 0,
  stationNom = "Station STAR ENERGY",
}) {
  let msg = `▶️ *PROGRAMME RÉACTIVÉ*\n`;
  msg += `📍 *Station :* ${stationNom}\n`;
  msg += `🏢 *Client :* ${clientNom}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `📑 *Programme N° :* ${programmeNumero}\n`;
  msg += `📉 *Solde disponible :* ${soldeRestant.toLocaleString("fr-FR")} Litres\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `✅ Votre programme est à nouveau *ACTIF*. Vos véhicules peuvent se présenter.\n`;
  msg += `_FuelOS — Gestion Carburant B2B_`;
  return msg;
}

/**
 * Message WhatsApp — Clôture d'un programme
 */
export function messageClotureProgramme({
  clientNom = "Client Partenaire",
  programmeNumero = "—",
  volumeTotal = 0,
  volumeConsomme = 0,
  stationNom = "Station STAR ENERGY",
  motif = "",
}) {
  const volumeNonConsomme = Math.max(0, volumeTotal - volumeConsomme);
  let msg = `🔴 *PROGRAMME CLÔTURÉ*\n`;
  msg += `📍 *Station :* ${stationNom}\n`;
  msg += `🏢 *Client :* ${clientNom}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `📑 *Programme N° :* ${programmeNumero}\n`;
  msg += `📊 *Volume autorisé :* ${volumeTotal.toLocaleString("fr-FR")} L\n`;
  msg += `✅ *Volume consommé :* ${volumeConsomme.toLocaleString("fr-FR")} L\n`;
  if (volumeNonConsomme > 0) {
    msg += `↩️ *Volume non consommé :* ${volumeNonConsomme.toLocaleString("fr-FR")} L\n`;
  }
  if (motif) msg += `📌 *Motif clôture :* ${motif}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `Ce programme est définitivement *clôturé*.\n`;
  msg += `Contactez la station pour tout nouveau programme.\n`;
  msg += `_FuelOS — Gestion Carburant B2B_`;
  return msg;
}

/**
 * Message WhatsApp — Programme proche de l'expiration
 */
export function messageExpirationProgramme({
  clientNom = "Client Partenaire",
  programmeNumero = "—",
  volumeRestant = 0,
  dateFin = "",
  joursRestants = 0,
  stationNom = "Station STAR ENERGY",
}) {
  let msg = `⏰ *ALERTE EXPIRATION PROGRAMME*\n`;
  msg += `📍 *Station :* ${stationNom}\n`;
  msg += `🏢 *Client :* ${clientNom}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `📑 *Programme N° :* ${programmeNumero}\n`;
  msg += `📉 *Solde restant :* ${volumeRestant.toLocaleString("fr-FR")} Litres\n`;
  if (dateFin) msg += `📅 *Date de fin :* ${dateFin}\n`;
  if (joursRestants > 0) msg += `⌛ *Jours restants :* ${joursRestants} jour(s)\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `⚠️ Pensez à renouveler votre programme avant expiration.\n`;
  msg += `_FuelOS — Gestion Carburant B2B_`;
  return msg;
}

/**
 * Message WhatsApp — Ajustement de quota d'un transporteur
 */
export function messageAjustementQuota({
  clientNom = "Client Partenaire",
  programmeNumero = "—",
  transporteurNom = "",
  immatriculation = "",
  ancienQuota = 0,
  nouveauQuota = 0,
  stationNom = "Station STAR ENERGY",
}) {
  const delta = nouveauQuota - ancienQuota;
  const sens = delta >= 0 ? "augmenté" : "réduit";
  let msg = `🔧 *AJUSTEMENT QUOTA TRANSPORTEUR*\n`;
  msg += `📍 *Station :* ${stationNom}\n`;
  msg += `🏢 *Client :* ${clientNom}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `📑 *Programme N° :* ${programmeNumero}\n`;
  msg += `🚗 *Véhicule :* ${transporteurNom} ${immatriculation ? `(${immatriculation})` : ""}\n`;
  msg += `🔢 *Ancien quota :* ${ancienQuota.toLocaleString("fr-FR")} L\n`;
  msg += `✅ *Nouveau quota :* ${nouveauQuota.toLocaleString("fr-FR")} L\n`;
  msg += `📊 *Variation :* quota *${sens}* de ${Math.abs(delta).toLocaleString("fr-FR")} L\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `_FuelOS — Gestion Carburant B2B_`;
  return msg;
}

// ── Notifications pompiste — Programmes de Bons ──────────────────────────────

/**
 * Message WhatsApp — Enregistrement d'un service (distribution à la pompe)
 */
export function messageServicePompiste({
  stationNom = "Station STAR ENERGY",
  programmeNumero = "—",
  immatriculation = "",
  transporteurNom = "",
  pompiste = "Pompiste",
  produit = "GASOIL",
  volumeAutorise = 0,
  volumeServi = 0,
  soldeRestant = 0,
  complet = false,
  date = "",
}) {
  const statut = complet ? "✅ SERVICE COMPLET" : "⚡ SERVICE PARTIEL";
  let msg = `⛽ *${statut}*\n`;
  msg += `📍 *Station :* ${stationNom}\n`;
  msg += `📑 *Programme N° :* ${programmeNumero}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `🚗 *Véhicule :* ${immatriculation}${transporteurNom ? ` — ${transporteurNom}` : ""}\n`;
  msg += `⛽ *Produit :* ${produit}\n`;
  msg += `📊 *Volume autorisé :* ${Number(volumeAutorise).toLocaleString("fr-FR")} L\n`;
  msg += `✅ *Volume réellement servi :* ${Number(volumeServi).toLocaleString("fr-FR")} L\n`;
  msg += `💧 *Solde restant :* ${Number(soldeRestant).toLocaleString("fr-FR")} L\n`;
  if (date) msg += `📅 *Date :* ${date}\n`;
  msg += `👷 *Pompiste :* ${pompiste}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  if (complet) {
    msg += `Programme entièrement exécuté sur ce bon.\n`;
  } else {
    msg += `Un solde de *${Number(soldeRestant).toLocaleString("fr-FR")} L* reste disponible.\n`;
  }
  msg += `_FuelOS — Gestion Carburant B2B_`;
  return msg;
}

/**
 * Message WhatsApp — Demande de régularisation soumise par le pompiste
 */
export function messageDemandeRegularisation({
  stationNom = "Station STAR ENERGY",
  programmeNumero = "—",
  immatriculation = "",
  pompiste = "Pompiste",
  typeDemande = "Autre",
  volumeAutorise = 0,
  volumeServi = 0,
  volumeRestant = 0,
  motif = "",
  date = "",
}) {
  let msg = `📋 *DEMANDE DE RÉGULARISATION*\n`;
  msg += `📍 *Station :* ${stationNom}\n`;
  msg += `📑 *Programme N° :* ${programmeNumero}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `🚗 *Véhicule :* ${immatriculation || "—"}\n`;
  msg += `📌 *Nature de la demande :* ${typeDemande}\n`;
  msg += `📊 *Volume autorisé :* ${Number(volumeAutorise).toLocaleString("fr-FR")} L\n`;
  msg += `✅ *Volume déjà servi :* ${Number(volumeServi).toLocaleString("fr-FR")} L\n`;
  msg += `💧 *Solde restant :* ${Number(volumeRestant).toLocaleString("fr-FR")} L\n`;
  if (motif) msg += `📝 *Motif :* ${motif}\n`;
  if (date)  msg += `📅 *Date :* ${date}\n`;
  msg += `👷 *Demandeur :* ${pompiste}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `⚠️ Cette demande est *en attente de validation* du gérant.\n`;
  msg += `_FuelOS — Gestion Carburant B2B_`;
  return msg;
}

/**
 * Message WhatsApp — Réponse du gérant sur une demande de régularisation
 */
export function messageReponseRegularisation({
  stationNom = "Station STAR ENERGY",
  programmeNumero = "—",
  pompiste = "Pompiste",
  typeDemande = "Demande",
  statut = "ACCEPTEE",
  reponseGerant = "",
  date = "",
}) {
  const accepted = (statut || "").toUpperCase() === "ACCEPTEE";
  const icon = accepted ? "✅" : statut.toUpperCase() === "REFUSEE" ? "❌" : "🔵";
  const label = accepted ? "ACCEPTÉE" : statut.toUpperCase() === "REFUSEE" ? "REFUSÉE" : "INFORMATION COMPLÉMENTAIRE DEMANDÉE";
  let msg = `${icon} *DEMANDE ${label}*\n`;
  msg += `📍 *Station :* ${stationNom}\n`;
  msg += `📑 *Programme N° :* ${programmeNumero}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `📌 *Type de demande :* ${typeDemande}\n`;
  msg += `👷 *Pompiste :* ${pompiste}\n`;
  if (reponseGerant) msg += `💬 *Réponse du gérant :* ${reponseGerant}\n`;
  if (date) msg += `📅 *Traitée le :* ${date}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `_FuelOS — Gestion Carburant B2B_`;
  return msg;
}

/**
 * Message WhatsApp — Signalement d'absence de véhicule
 */
export function messageAbsenceVehicule({
  stationNom = "Station STAR ENERGY",
  programmeNumero = "—",
  immatriculation = "",
  pompiste = "Pompiste",
  motif = "Véhicule non présenté",
  soldeRestant = 0,
  date = "",
}) {
  let msg = `🚫 *ABSENCE DE VÉHICULE SIGNALÉE*\n`;
  msg += `📍 *Station :* ${stationNom}\n`;
  msg += `📑 *Programme N° :* ${programmeNumero}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `🚗 *Véhicule attendu :* ${immatriculation || "—"}\n`;
  msg += `📝 *Motif :* ${motif}\n`;
  msg += `💧 *Solde restant disponible :* ${Number(soldeRestant).toLocaleString("fr-FR")} L\n`;
  if (date) msg += `📅 *Date :* ${date}\n`;
  msg += `👷 *Signalé par :* ${pompiste}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `Le bon reste disponible pour un prochain passage.\n`;
  msg += `_FuelOS — Gestion Carburant B2B_`;
  return msg;
}

/**
 * Message WhatsApp — Anomalie détectée (double enregistrement, dépassement bloqué…)
 */
export function messageAnomalieProgramme({
  stationNom = "Station STAR ENERGY",
  programmeNumero = "—",
  immatriculation = "",
  pompiste = "Pompiste",
  typeAnomalie = "Anomalie",
  detail = "",
  date = "",
}) {
  let msg = `⚠️ *ANOMALIE DÉTECTÉE — PROGRAMME DE BONS*\n`;
  msg += `📍 *Station :* ${stationNom}\n`;
  msg += `📑 *Programme N° :* ${programmeNumero}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `🚗 *Véhicule :* ${immatriculation || "—"}\n`;
  msg += `🔴 *Type d'anomalie :* ${typeAnomalie}\n`;
  if (detail) msg += `📝 *Détail :* ${detail}\n`;
  if (date)   msg += `📅 *Date :* ${date}\n`;
  msg += `👷 *Signalé par :* ${pompiste}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `🔔 Vérification recommandée par le gérant ou l'administrateur.\n`;
  msg += `_FuelOS — Gestion Carburant B2B_`;
  return msg;
}
