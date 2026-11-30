import { clearCache } from '../state/cache';
import { deleteTokens, migrateLegacyTokens, readTokens, writeTokens } from '../auth/secureStorage';

export const API_BASE_URL = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3000';

let accessToken: string | null = null;
let refreshToken: string | null = null;

/** Jetons du stockage sécurisé (ceux d'une ancienne version, en AsyncStorage, y sont d'abord déplacés). */
export async function loadStoredTokens(): Promise<{ accessToken: string | null; refreshToken: string | null }> {
  await migrateLegacyTokens();
  const stored = await readTokens();
  accessToken = stored.accessToken;
  refreshToken = stored.refreshToken;
  sessionExpired = false;
  return { accessToken, refreshToken };
}

export async function setTokens(tokens: { accessToken: string; refreshToken: string }): Promise<void> {
  sessionExpired = false;
  accessToken = tokens.accessToken;
  refreshToken = tokens.refreshToken;
  await writeTokens(tokens);
}

export async function clearTokens(): Promise<void> {
  accessToken = null;
  refreshToken = null;
  await deleteTokens();
}

export function currentRefreshToken(): string | null {
  return refreshToken;
}

export class ApiError extends Error {
  /** Code métier renvoyé par le backend (PIN_SETUP_REQUIRED, INVALID_PIN, SESSION_INVALID, TOO_MANY_ATTEMPTS…). */
  constructor(
    public status: number,
    message: string,
    public code?: string,
    /** Blocage des tentatives (429 TOO_MANY_ATTEMPTS) : secondes avant de pouvoir réessayer. */
    public retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

/**
 * Le serveur exige la création du code personnel (403 PIN_SETUP_REQUIRED) :
 * l'AuthProvider s'y abonne pour basculer immédiatement sur cet écran.
 */
let pinSetupRequiredHandler: (() => void) | null = null;
export function onPinSetupRequired(handler: (() => void) | null): void {
  pinSetupRequiredHandler = handler;
}

/**
 * La session est définitivement invalide (refresh refusé en 401, ou 401 sans
 * refresh token disponible) : l'AuthProvider s'y abonne pour revenir à
 * l'écran verrouillé (ou de connexion) en gardant la personne connue.
 */
let sessionExpiredHandler: (() => void) | null = null;
export function onSessionExpired(handler: (() => void) | null): void {
  sessionExpiredHandler = handler;
}

// Vrai dès l'expiration constatée, jusqu'aux prochains jetons valides : un seul
// nettoyage et un seul signal, même si plusieurs requêtes échouent en même temps.
let sessionExpired = false;

async function expireSession(): Promise<void> {
  if (sessionExpired) return;
  sessionExpired = true;
  await clearTokens();
  sessionExpiredHandler?.();
}

async function rawFetch(path: string, options: { method?: string; body?: unknown; withAuth?: boolean } = {}) {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (options.withAuth !== false && accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  const res = await fetch(`${API_BASE_URL}${path}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok) {
    // ValidationPipe renvoie un tableau quand plusieurs champs échouent :
    // toujours un message unique et lisible ici, jamais un tableau brut affiché tel quel.
    const raw = data && (data.message ?? data.error);
    const message = Array.isArray(raw) ? raw[0] : raw;
    const code = data && typeof data.code === 'string' ? data.code : undefined;
    if (res.status === 403 && code === 'PIN_SETUP_REQUIRED') pinSetupRequiredHandler?.();
    const retryAfterSeconds = data && typeof data.retryAfterSeconds === 'number' ? data.retryAfterSeconds : undefined;
    throw new ApiError(res.status, message ?? `Erreur ${res.status}`, code, retryAfterSeconds);
  }
  // N'importe quelle mutation qui réussit (POST/PATCH/PUT/DELETE, hors /auth/*)
  // invalide TOUT le cache mémoire, jamais une invalidation ciblée par écran à
  // retenir manuellement pour chaque nouvelle mutation.
  if (method !== 'GET' && !path.startsWith('/auth/')) {
    clearCache();
  }
  return data;
}

// Le refresh token est à usage unique côté backend (rotation : l'ancien est
// révoqué dès qu'un nouveau est émis). refreshPromise sérialise : un seul
// refresh en vol à la fois, toutes les requêtes en 401 concurrentes attendent
// la MÊME promesse et rejouent ensuite avec le nouveau token.
let refreshPromise: Promise<{ accessToken: string; refreshToken: string }> | null = null;

function refreshTokens(): Promise<{ accessToken: string; refreshToken: string }> {
  if (!refreshPromise) {
    const tokenAtStart = refreshToken;
    refreshPromise = (async () => {
      try {
        const tokens = await rawFetch('/auth/refresh', { method: 'POST', body: { refreshToken: tokenAtStart }, withAuth: false });
        await setTokens(tokens);
        return tokens;
      } catch (err) {
        // 401 = refresh token expiré/révoqué : jamais réessayé, effacé partout.
        // Réseau ou 5xx : erreur transitoire, les jetons restent intacts.
        if (err instanceof ApiError && err.status === 401) {
          await expireSession();
          throw new ApiError(401, err.message, 'SESSION_INVALID');
        }
        throw err;
      } finally {
        refreshPromise = null;
      }
    })();
  }
  return refreshPromise;
}

/** Rejoue une requête après un rafraîchissement de token en cas de 401 (access token expiré). */
async function apiFetch(path: string, options: { method?: string; body?: unknown; withAuth?: boolean } = {}) {
  try {
    return await rawFetch(path, options);
  } catch (err) {
    // Seul un 401 SANS code métier signifie « jeton d'accès expiré » : un mauvais
    // code (INVALID_CREDENTIAL…) n'est jamais rejoué, ce qui compterait deux échecs.
    if (err instanceof ApiError && err.status === 401 && !err.code && options.withAuth !== false) {
      if (refreshToken) {
        await refreshTokens();
        return rawFetch(path, options);
      }
      // Jeton d'accès refusé et aucun refresh token : rien à renouveler.
      await expireSession();
      throw new ApiError(401, err.message, 'SESSION_INVALID');
    }
    throw err;
  }
}

export function checkHealth() {
  return apiFetch('/health', { withAuth: false });
}

// ---------- Auth ----------
/** N'émet jamais de token directement — l'email doit d'abord être confirmé via verifyEmailOtp. */
export const signup = (email: string, password: string, firstName: string, lastName: string) =>
  apiFetch('/auth/signup', { method: 'POST', body: { email, password, firstName, lastName }, withAuth: false });

export const verifyEmailOtp = (email: string, code: string): Promise<AuthResultApi> =>
  apiFetch('/auth/verify-email-otp', { method: 'POST', body: { email, code }, withAuth: false });

export const resendEmailOtp = (email: string) =>
  apiFetch('/auth/resend-email-otp', { method: 'POST', body: { email }, withAuth: false });

/** Résultat d'une authentification réussie (login, déverrouillage, code créé, code réinitialisé). */
export interface AuthResultApi {
  accessToken: string;
  refreshToken: string;
  /** true = ancien mot de passe : création du code personnel obligatoire. */
  mustSetPin: boolean;
  user: { id: string; firstName: string };
}

export interface AuthSessionApi {
  userId: string;
  firstName: string;
  /** Conservé dans le stockage sécurisé, jamais affiché. */
  email: string;
  mustSetPin: boolean;
}

export const login = (email: string, password: string): Promise<AuthResultApi> =>
  apiFetch('/auth/login', { method: 'POST', body: { email, password }, withAuth: false });

export const logout = (token: string) => apiFetch('/auth/logout', { method: 'POST', body: { refreshToken: token }, withAuth: false });

/** Déverrouillage : code vérifié par le serveur pour l'utilisateur de la session. */
export const unlock = (token: string, pin: string): Promise<AuthResultApi> =>
  apiFetch('/auth/unlock', { method: 'POST', body: { refreshToken: token, pin }, withAuth: false });

export const getAuthSession = (): Promise<AuthSessionApi> => apiFetch('/auth/session');

export const setPin = (currentCredential: string, newPin: string): Promise<AuthResultApi> =>
  apiFetch('/auth/pin', { method: 'POST', body: { currentCredential, newPin } });

/** « Modifier mon code » — vérifie le code actuel côté serveur (401 INVALID_PIN si incorrect, jamais rejoué). */
export const verifyPin = (pin: string): Promise<{ valid: true }> => apiFetch('/auth/pin/verify', { method: 'POST', body: { pin } });

export const requestPinReset = (email: string): Promise<{ sent: true }> =>
  apiFetch('/auth/pin-reset/request', { method: 'POST', body: { email }, withAuth: false });

export const verifyPinReset = (email: string, code: string): Promise<{ resetToken: string }> =>
  apiFetch('/auth/pin-reset/verify', { method: 'POST', body: { email, code }, withAuth: false });

export const completePinReset = (resetToken: string, newPin: string): Promise<AuthResultApi> =>
  apiFetch('/auth/pin-reset/complete', { method: 'POST', body: { resetToken, newPin }, withAuth: false });

export const getMe = () => apiFetch('/me');

// ---------- Foyer ----------
export const createHousehold = (name: string) => apiFetch('/households', { method: 'POST', body: { name } });

export interface HouseholdMembershipApi {
  id: string;
  role: 'admin' | 'member' | 'read_only';
  user: { id: string; firstName: string; lastName: string; email: string; color: string | null };
}

export interface HouseholdApi {
  id: string;
  name: string;
  currency: string;
  monthStartDay: number;
  memberships: HouseholdMembershipApi[];
}

export const getMyHousehold = (): Promise<HouseholdApi> => apiFetch('/households/me');

/** Couleur d'une personne (User.color, clé de PERSON_COLOR_OPTIONS ou null = neutre) — réservé aux admins du foyer. */
export const updateMemberColor = (memberId: string, color: string | null): Promise<HouseholdMembershipApi> =>
  apiFetch(`/households/members/${memberId}/color`, { method: 'PATCH', body: { color } });

/** Début du mois financier (§ Paramètres) — 1 à 28, réservé aux admins du foyer. */
export const updateHouseholdSettings = (data: { monthStartDay: number }) => apiFetch('/households/settings', { method: 'PATCH', body: data });

export const createInvite = () => apiFetch('/households/invites', { method: 'POST', body: {} });

export const joinHousehold = (code: string) => apiFetch('/households/join', { method: 'POST', body: { code } });

export const listHouseholdMemberships = () => apiFetch('/households/memberships');

export const switchActiveHousehold = (householdId: string) =>
  apiFetch('/households/switch-active', { method: 'POST', body: { householdId } });

/** "Réinitialiser les données" (§17) — supprime les données financières du foyer, jamais l'identité/auth. */
export const resetHouseholdData = () => apiFetch('/households/reset', { method: 'POST' });

// ---------- Catégories ----------
export interface CategoryApi {
  id: string;
  name: string;
  active: boolean;
  sortOrder: number;
  isDefaultFallback: boolean;
}

export const listCategories = (): Promise<CategoryApi[]> => apiFetch('/categories');
export const createCategory = (name: string) => apiFetch('/categories', { method: 'POST', body: { name } });

/** Catégories (Organisation → Catégories, §11) — renommage ; "Autres" ne peut jamais être désactivée (refusé côté backend). */
export const renameCategory = (id: string, name: string): Promise<CategoryApi> => apiFetch(`/categories/${id}`, { method: 'PATCH', body: { name } });

/** Désactivation logique — jamais de suppression réelle, l'historique n'est jamais perdu. */
export const archiveCategory = (id: string): Promise<CategoryApi> => apiFetch(`/categories/${id}`, { method: 'DELETE' });

/** Réactiver une catégorie désactivée. */
export const reactivateCategory = (id: string): Promise<CategoryApi> => apiFetch(`/categories/${id}`, { method: 'PATCH', body: { active: true } });

// ---------- Comptes / sous-comptes ----------
export interface SubaccountApi {
  id: string;
  accountId: string;
  name: string;
  active: boolean;
  balance: number;
}

/** Propriétaire structuré (lot "responsable automatique") — INDIVIDUAL exige ownerMemberId, SHARED/UNDEFINED l'exigent null (invariant garanti par le backend). */
export type AccountOwnerType = 'INDIVIDUAL' | 'SHARED' | 'UNDEFINED';

export interface AccountApi {
  id: string;
  name: string;
  bank: string | null;
  type: string;
  ownerType: AccountOwnerType;
  ownerMemberId: string | null;
  /** Simple libellé d'affichage libre — jamais lu pour déterminer ownerType ni le responsable proposé. */
  ownerLabel: string | null;
  active: boolean;
  /** Couleur de carte choisie par l'utilisateur (Lot ciblé §1) — clé de palette prédéfinie, null si compte créé avant cette fonctionnalité. */
  colorKey: string | null;
  balance: number;
  nonAffecte: number;
  subaccounts: SubaccountApi[];
}

/** `includeInactive` (Organisation → Comptes, §7) — jamais passé à `true` par les sélecteurs de nouvelle opération. */
export const listAccounts = (includeInactive = false): Promise<AccountApi[]> =>
  apiFetch(`/accounts${includeInactive ? '?includeInactive=true' : ''}`);
export const getAccount = (id: string): Promise<AccountApi> => apiFetch(`/accounts/${id}`);

export const createAccount = (data: {
  name: string;
  bank?: string;
  type?: string;
  ownerType?: AccountOwnerType;
  ownerMemberId?: string | null;
  ownerLabel?: string | null;
  openingBalance?: string;
  colorKey?: string;
}) => apiFetch('/accounts', { method: 'POST', body: data });

export const createSubaccount = (data: { accountId: string; name: string; initialAllocation?: string }) =>
  apiFetch('/accounts/subaccounts', { method: 'POST', body: data });

/** "Modifier" (Détail compte/sous-compte) — renommage uniquement, écran très simple. */
export const renameAccount = (id: string, name: string): Promise<AccountApi> => apiFetch(`/accounts/${id}`, { method: 'PATCH', body: { name } });
export const renameSubaccount = (id: string, name: string): Promise<SubaccountApi> => apiFetch(`/accounts/subaccounts/${id}`, { method: 'PATCH', body: { name } });

/** Comptes (Organisation → Comptes, §7-§8) — édition complète + désactivation/réactivation logique, jamais de suppression physique. */
export const updateAccount = (
  id: string,
  data: {
    name?: string;
    bank?: string;
    type?: string;
    ownerType?: AccountOwnerType;
    ownerMemberId?: string | null;
    ownerLabel?: string | null;
    active?: boolean;
    colorKey?: string;
  },
): Promise<AccountApi> => apiFetch(`/accounts/${id}`, { method: 'PATCH', body: data });

/** Épargne & sous-comptes (§9-§10) — renommage + désactivation/réactivation logique, jamais de suppression physique. */
export const updateSubaccount = (id: string, data: { name?: string; active?: boolean }): Promise<SubaccountApi> =>
  apiFetch(`/accounts/subaccounts/${id}`, { method: 'PATCH', body: data });

// ---------- Opérations financières (réalisées) ----------
export type OperationKind = 'EXPENSE' | 'INCOME' | 'TRANSFER' | 'SAVINGS_CONTRIBUTION' | 'MEDICAL_REIMBURSEMENT' | 'OPENING_BALANCE';
export type BudgetImpact = 'NORMAL' | 'ALREADY_FUNDED' | 'EXCLUDED';

export interface LedgerEntryApi {
  id: string;
  accountId: string;
  subaccountId: string | null;
  amount: number;
  affectsAccountBalance: boolean;
}

export interface FinancialOperationApi {
  id: string;
  kind: OperationKind;
  label: string;
  date: string;
  amount: number;
  categoryId: string | null;
  sourceAccountId: string | null;
  sourceSubaccountId: string | null;
  destinationAccountId: string | null;
  destinationSubaccountId: string | null;
  budgetImpact: BudgetImpact;
  reversalOfOperationId: string | null;
  reversalReason: string | null;
  correctionOfOperationId: string | null;
  /** "Afficher dans le Planning" (lot dépense ponctuelle) — ne change jamais le ledger/les soldes/l'historique, uniquement la visibilité dans le Planning. */
  includeInPlanning: boolean;
  createdAt: string;
  ledgerEntries: LedgerEntryApi[];
}

export interface FinancialOperationDetailApi extends FinancialOperationApi {
  reversals: FinancialOperationApi[];
  reversalOfOperation: FinancialOperationApi | null;
  correctedByOperations: FinancialOperationApi[];
  correctionOfOperation: FinancialOperationApi | null;
}

/** Historique filtré (Détail compte/sous-compte, §8/§9) — jamais un filtrage client sur tout l'historique du foyer. */
export const listFinancialOperations = (filters?: { accountId?: string; subaccountId?: string }): Promise<FinancialOperationApi[]> => {
  const params = new URLSearchParams();
  if (filters?.subaccountId) params.set('subaccountId', filters.subaccountId);
  else if (filters?.accountId) params.set('accountId', filters.accountId);
  const qs = params.toString();
  return apiFetch(`/financial-operations${qs ? `?${qs}` : ''}`);
};
export const getFinancialOperation = (id: string): Promise<FinancialOperationDetailApi> => apiFetch(`/financial-operations/${id}`);

export const createFinancialOperation = (data: {
  kind: OperationKind;
  label: string;
  date: string;
  amount: string;
  categoryId?: string;
  sourceAccountId?: string;
  sourceSubaccountId?: string;
  destinationAccountId?: string;
  destinationSubaccountId?: string;
  reversalOfOperationId?: string;
  reversalReason?: string;
  /** Ajouter > "Remboursable par mutuelle ?" (visible si Catégorie=Santé). */
  createMedicalClaim?: boolean;
  /** "Afficher dans le Planning" (Ajouter > Dépense > Réalisée uniquement) — réservé aux dépenses, défaut true si omis. */
  includeInPlanning?: boolean;
}) => apiFetch('/financial-operations', { method: 'POST', body: data });

/** "Annuler" une transaction réalisée (§4) — reversal exact construit côté serveur, jamais côté client. */
export const cancelFinancialOperation = (id: string, data?: { reason?: string }): Promise<FinancialOperationApi> =>
  apiFetch(`/financial-operations/${id}/cancel`, { method: 'POST', body: data ?? {} });

/** "Modifier" une transaction réalisée (§4) — reversal + nouvelle opération corrigée, atomique côté serveur. */
export const correctFinancialOperation = (
  id: string,
  data: { label: string; date: string; amount: string; categoryId?: string; reason?: string },
): Promise<FinancialOperationApi> => apiFetch(`/financial-operations/${id}/correct`, { method: 'POST', body: data });

// ---------- Opérations planifiées (Planning) ----------
export type PlannedOperationKind = 'EXPENSE' | 'INCOME' | 'SAVINGS_CONTRIBUTION';
export type PlannedOperationStatus = 'PENDING' | 'REALIZED' | 'CANCELLED';
/**
 * Lot "refonte Planning/À faire" §1 (correction prioritaire) — origine de
 * l'affectation du responsable, JAMAIS déduite des noms/libellés : AUTO =
 * hérité du propriétaire structuré du compte réel source (cascadé à chaque
 * changement de propriétaire) ; MANUAL = choisi explicitement (protégé,
 * jamais écrasé). Omis à la création/modification -> MANUAL côté backend
 * (défaut sûr) : seul AUTO rend une échéance éligible à la cascade.
 */
export type ResponsibleSource = 'AUTO' | 'MANUAL';

export interface PlannedOperationApi {
  id: string;
  kind: PlannedOperationKind;
  label: string;
  expectedDate: string;
  expectedAmount: number;
  categoryId: string | null;
  sourceAccountId: string | null;
  sourceSubaccountId: string | null;
  destinationAccountId: string | null;
  destinationSubaccountId: string | null;
  status: PlannedOperationStatus;
  realizedOperationId: string | null;
  /** Lot "À faire" — RESPONSABLE ≠ SOURCE, jamais déduit des champs source/destination ci-dessus. */
  responsibleMemberId: string | null;
  responsibleSource: ResponsibleSource;
  includeInTodo: boolean;
}

export const listPlannedOperations = (): Promise<PlannedOperationApi[]> => apiFetch('/planned-operations');

export const createPlannedOperation = (data: {
  kind: PlannedOperationKind;
  label: string;
  expectedDate: string;
  expectedAmount: string;
  categoryId?: string;
  recurrenceRuleId?: string;
  sourceAccountId?: string;
  sourceSubaccountId?: string;
  destinationAccountId?: string;
  destinationSubaccountId?: string;
  responsibleMemberId?: string;
  responsibleSource?: ResponsibleSource;
  includeInTodo?: boolean;
}) => apiFetch('/planned-operations', { method: 'POST', body: data });

/**
 * sourceAccountId/sourceSubaccountId/destinationAccountId/destinationSubaccountId
 * (lot "choisir la source au moment du paiement") : source RÉELLE de CE
 * paiement, jamais écrite sur l'échéance elle-même (qui garde sa source
 * prévue). Omettre ces champs réutilise la source prévue, comportement
 * historique inchangé. Fournir *AccountId sans *SubaccountId signifie
 * explicitement "compte principal direct" — toujours envoyer la paire
 * complète issue du même Select, jamais un champ isolé.
 */
export interface RealizePlannedOperationData {
  actualAmount: string;
  actualDate?: string;
  label?: string;
  sourceAccountId?: string;
  sourceSubaccountId?: string;
  destinationAccountId?: string;
  destinationSubaccountId?: string;
}

export const realizePlannedOperation = (id: string, data: RealizePlannedOperationData) =>
  apiFetch(`/planned-operations/${id}/realize`, { method: 'POST', body: data });

export const cancelPlannedOperation = (id: string) => apiFetch(`/planned-operations/${id}/cancel`, { method: 'POST' });

/** Paiement partiel (Planning, appui long, §correction) — enregistre le montant réellement payé maintenant sans clore l'échéance : le reste à payer continue d'exister (expectedAmount réduit, status reste PENDING). */
export const partialRealizePlannedOperation = (id: string, data: RealizePlannedOperationData) =>
  apiFetch(`/planned-operations/${id}/partial-realize`, { method: 'POST', body: data });

/** Modifier UNE occurrence (appui long, ex. prévu 700 -> réel ajusté avant paiement) — ne touche jamais la règle. */
export const updatePlannedOperation = (
  id: string,
  data: {
    expectedAmount?: string;
    expectedDate?: string;
    label?: string;
    categoryId?: string;
    sourceAccountId?: string;
    sourceSubaccountId?: string;
    destinationAccountId?: string;
    destinationSubaccountId?: string;
    responsibleMemberId?: string;
    responsibleSource?: ResponsibleSource;
    includeInTodo?: boolean;
  },
): Promise<PlannedOperationApi> => apiFetch(`/planned-operations/${id}`, { method: 'PATCH', body: data });

/** "Annuler le paiement" (case verte, appui long) — renversement validé, jamais de suppression de la transaction d'origine. */
export const unrealizePlannedOperation = (id: string): Promise<PlannedOperationApi> => apiFetch(`/planned-operations/${id}/unrealize`, { method: 'POST' });

// ---------- Dossiers santé / mutuelle (§10) ----------
export interface MedicalReimbursementApi {
  id: string;
  claimId: string;
  amount: number;
  date: string;
  operationId: string;
  allocationSubaccountId: string | null;
}

export interface MedicalClaimApi {
  id: string;
  sourceOperationId: string;
  subaccountId: string | null;
  label: string;
  amountEngaged: number;
  amountReimbursed: number;
  reste: number;
  status: 'PENDING' | 'CLOSED';
  closedAt: string | null;
  createdAt: string;
  reimbursements: MedicalReimbursementApi[];
}

export const listMedicalClaims = (subaccountId?: string): Promise<MedicalClaimApi[]> =>
  apiFetch(`/medical-claims${subaccountId ? `?subaccountId=${subaccountId}` : ''}`);

/** "J'ai reçu un remboursement" — crée l'opération MEDICAL_REIMBURSEMENT + la ligne dédiée. */
export const addMedicalReimbursement = (
  claimId: string,
  data: { amount: string; date: string; destinationAccountId: string; allocationSubaccountId?: string },
): Promise<MedicalClaimApi> => apiFetch(`/medical-claims/${claimId}/reimbursements`, { method: 'POST', body: data });

/** Clôture manuelle (§8) — dossier terminé même avec un reste à charge non nul, jamais de modification des montants. */
export const closeMedicalClaimManually = (claimId: string): Promise<MedicalClaimApi> => apiFetch(`/medical-claims/${claimId}/close`, { method: 'POST' });

// ---------- Règles de récurrence (Ajouter > Type=Récurrente, §11 / Checkpoint 3 §18-19) ----------
export type RecurrenceFrequency = 'WEEKLY' | 'MONTHLY' | 'BIMONTHLY' | 'QUARTERLY' | 'SEMIANNUAL' | 'YEARLY' | 'ONCE';

export interface RecurrenceRuleApi {
  id: string;
  frequency: RecurrenceFrequency;
  anchorDate: string;
  label: string | null;
  active: boolean;
  kind: PlannedOperationKind;
  expectedAmount: number;
  categoryId: string | null;
  sourceAccountId: string | null;
  sourceSubaccountId: string | null;
  destinationAccountId: string | null;
  destinationSubaccountId: string | null;
  /** Lot "À faire" — RESPONSABLE ≠ SOURCE, jamais déduit des champs source/destination ci-dessus. */
  responsibleMemberId: string | null;
  responsibleSource: ResponsibleSource;
  includeInTodo: boolean;
}

export const listRecurrenceRules = (): Promise<RecurrenceRuleApi[]> => apiFetch('/recurrence-rules');

export const createRecurrenceRule = (data: {
  frequency: RecurrenceFrequency;
  anchorDate: string;
  label?: string;
  kind: PlannedOperationKind;
  expectedAmount: string;
  categoryId?: string;
  sourceAccountId?: string;
  sourceSubaccountId?: string;
  destinationAccountId?: string;
  destinationSubaccountId?: string;
  responsibleMemberId?: string;
  responsibleSource?: ResponsibleSource;
  includeInTodo?: boolean;
}): Promise<RecurrenceRuleApi> => apiFetch('/recurrence-rules', { method: 'POST', body: data });

/**
 * Modifier une règle (§19, lot "modifier une échéance récurrente") :
 * applyFrom pilote "cette occurrence seulement" (jamais le gabarit — passer
 * alors par updatePlannedOperation sur l'occurrence pivot) vs "cette
 * occurrence et les suivantes" (gabarit + occurrences PENDING à partir de
 * fromDate). frequency/anchorDate (optionnels, THIS_AND_FOLLOWING
 * uniquement) réalignent la périodicité/le jour de référence à partir du
 * pivot — jamais l'historique avant fromDate. active:false sur
 * THIS_AND_FOLLOWING arrête la série à partir du pivot (annule aussi les
 * occurrences déjà générées à partir de fromDate).
 */
export const updateRecurrenceRule = (
  id: string,
  data: {
    applyFrom: 'THIS_OCCURRENCE' | 'THIS_AND_FOLLOWING';
    fromDate: string;
    expectedAmount?: string;
    label?: string;
    categoryId?: string;
    sourceAccountId?: string;
    sourceSubaccountId?: string;
    destinationAccountId?: string;
    destinationSubaccountId?: string;
    active?: boolean;
    frequency?: RecurrenceFrequency;
    anchorDate?: string;
    responsibleMemberId?: string;
    responsibleSource?: ResponsibleSource;
    includeInTodo?: boolean;
  },
): Promise<RecurrenceRuleApi> => apiFetch(`/recurrence-rules/${id}`, { method: 'PATCH', body: data });

// ---------- Planning multi-mois (Checkpoint 3) ----------
export type PlanningCellStatus = 'EMPTY' | 'PENDING' | 'REALIZED' | 'MIXED';

export interface PlanningCellItemApi {
  type: 'PLANNED_PENDING' | 'PLANNED_REALIZED' | 'REAL_UNPLANNED';
  plannedOperationId?: string;
  financialOperationId?: string;
  label: string;
  amount: number;
  date: string;
  sourceAccountId: string | null;
  sourceSubaccountId: string | null;
  destinationAccountId: string | null;
  destinationSubaccountId: string | null;
  recurrenceRuleId?: string | null;
  categoryId?: string | null;
  kind?: PlannedOperationKind;
  /** Lot "À faire" — RESPONSABLE ≠ SOURCE, jamais déduit des champs source/destination ci-dessus. */
  responsibleMemberId?: string | null;
  /**
   * Lot "paiements partiels successifs" — uniquement sur un item
   * PLANNED_PENDING : le montant PRÉVU d'origine (constant), alors que
   * `amount` porte le RESTE à payer. "Déjà payé" = expectedAmount - amount.
   * Permet de reconstruire une action "Payer / Ajuster" depuis une case
   * ambiguë (CategoryDetailModal), où singleOccurrence n'est pas renseigné.
   */
  expectedAmount?: number;
}

export interface PlanningSingleOccurrenceApi {
  plannedOperationId: string;
  status: 'PENDING' | 'REALIZED';
  expectedAmount: number;
  /**
   * "Déjà payé" cumulé (paiements partiels + éventuel paiement final),
   * jamais la seule dernière opération. `null` tant qu'aucun paiement n'a
   * encore été enregistré. Positif et < expectedAmount pour une échéance
   * PENDING partiellement payée — le reste à payer = expectedAmount - ceci.
   */
  realizedAmount: number | null;
  sourceAccountId: string | null;
  sourceSubaccountId: string | null;
  destinationAccountId: string | null;
  destinationSubaccountId: string | null;
  /** Lot "modifier une échéance récurrente" — non-null uniquement si cette occurrence provient d'une récurrence (affiche alors le choix "cette échéance uniquement / et les suivantes"). */
  recurrenceRuleId: string | null;
  categoryId: string | null;
  kind: PlannedOperationKind;
  /** Lot "À faire" — RESPONSABLE ≠ SOURCE, jamais déduit des champs source/destination ci-dessus. */
  responsibleMemberId: string | null;
  /** Lot "refonte Planning/À faire" — date prévue de cette occurrence : un seul objet occurrence utilisable à l'identique depuis Planning ET À faire (ActionSheet unique, choix "cette échéance / et les suivantes" compris), sans jamais retrouver une cellule à part. */
  expectedDate: string;
  /** Lot "refonte Planning/À faire" — non-null uniquement si status=REALIZED, pour "Voir la transaction" depuis l'ActionSheet unique. */
  realizedOperationId: string | null;
}

export interface PlanningCellApi {
  displayAmount: number;
  budgetAmount: number;
  pendingAmount: number;
  realizedAmount: number;
  status: PlanningCellStatus;
  singleOccurrence: PlanningSingleOccurrenceApi | null;
  items: PlanningCellItemApi[];
}

export interface PlanningRowApi {
  key: string;
  label: string;
  categoryId?: string;
  /** Titre de regroupement visuel uniquement (Lot ciblé §5) — jamais une ligne financière. */
  categoryLabel?: string;
  cells: Record<string, PlanningCellApi>;
}

/**
 * Lot "Planning allégé" (correction recette) — remplace l'ancienne synthèse
 * (depensesPrevues/Payees/Reste, epargnePrevue/Versee/Reste,
 * depensesCouvertes/AProvisionner, balanceMensuelle/Cumulee), devenue
 * incohérente avec TOTAL DÉPENSES/VERSEMENTS affichés dans le même tableau —
 * cf. backend planning.util.ts pour la cause exacte. REVENUS/DÉPENSES/
 * VERSEMENTS de la nouvelle synthèse SONT totalRevenus/totalDepenses/
 * totalEpargne (même agrégat que TOTAL REVENUS/DÉPENSES/VERSEMENTS du
 * tableau, aucun second calcul).
 */
export interface PlanningMonthSyntheseApi {
  totalRevenus: number;
  totalDepenses: number;
  totalEpargne: number;
  /** = totalRevenus - totalDepenses - totalEpargne (ex-balanceMensuelle, jamais "balance"). */
  resultatPrevu: number;
  /** Cumul de resultatPrevu depuis le mois courant jusqu'à ce mois inclus (ex-balanceCumulee) — null pour un mois passé. */
  projectionCumulee: number | null;
  /**
   * "Reste à exécuter" (mois COURANT uniquement — premier mois de `months` —
   * `null` pour tout autre mois) : somme des RESTES (jamais des prévus) des
   * dépenses/versements encore à payer ce mois.
   */
  resteDepenses: number | null;
  resteVersements: number | null;
  /**
   * Couverture combinée dépenses+versements restants, PAR SOURCE (compte ou
   * enveloppe) — mois courant uniquement, sinon null. true = "✓ Couvert".
   */
  couverte: boolean | null;
  /** Montant à provisionner si couverte === false (mois courant uniquement, sinon null). */
  aProvisionner: number | null;
}

export interface PlanningTableApi {
  months: string[];
  revenus: PlanningRowApi[];
  depenses: PlanningRowApi[];
  epargne: PlanningRowApi[];
  synthese: Record<string, PlanningMonthSyntheseApi>;
  /** Mois courant réel ("AAAA-MM") — absent d'un backend antérieur : months[0]. */
  currentMonth?: string;
}

/**
 * Endpoint agrégé unique — jamais 1 requête par ligne/mois/catégorie.
 * `from` ("AAAA-MM") : premier mois de la plage, indépendant de l'horizon ;
 * absent = mois courant.
 */
export const getPlanning = (months: number, from?: string | null): Promise<PlanningTableApi> =>
  apiFetch(`/planning?months=${months}${from ? `&from=${from}` : ''}`);

// ---------- Plans financiers (Checkpoint 3/4) ----------
export interface FinancialPlanDeadlineItemApi {
  plannedOperationId: string;
  itemId: string | null;
  label: string;
  amount: number;
  status: 'PENDING' | 'REALIZED';
}

export interface FinancialPlanDeadlineSummaryApi {
  deadlineId: string;
  label: string;
  dueDate: string;
  /** Montant propre de l'échéance, saisi à sa création — jamais additionné à totalPrevu (déjà inclus dedans). */
  expectedAmount: number | null;
  totalPrevu: number;
  disponible: number;
  reste: number;
  monthsRemaining: number;
  recommendedMonthly: number;
  paid: boolean;
  items: FinancialPlanDeadlineItemApi[];
}

export interface FinancialPlanItemApi {
  id: string;
  label: string;
  expectedAmount: number | null;
  frequency: RecurrenceFrequency;
  active: boolean;
}

export interface FinancialPlanApi {
  id: string;
  label: string;
  accountId: string | null;
  subaccountId: string | null;
  disponibleActuel: number | null;
  items: FinancialPlanItemApi[];
  deadlines: FinancialPlanDeadlineSummaryApi[];
  nextDeadline: FinancialPlanDeadlineSummaryApi | null;
}

export const listFinancialPlans = (): Promise<FinancialPlanApi[]> => apiFetch('/financial-plans');
export const getFinancialPlan = (id: string): Promise<FinancialPlanApi> => apiFetch(`/financial-plans/${id}`);

export const createFinancialPlan = (data: {
  label: string;
  accountId?: string;
  subaccountId?: string;
  items?: { label: string; expectedAmount?: string; frequency?: RecurrenceFrequency }[];
  deadlines?: { label: string; dueDate: string }[];
}): Promise<FinancialPlanApi> => apiFetch('/financial-plans', { method: 'POST', body: data });

export const updateFinancialPlan = (id: string, data: { label?: string; accountId?: string; subaccountId?: string }): Promise<FinancialPlanApi> =>
  apiFetch(`/financial-plans/${id}`, { method: 'PATCH', body: data });

/** Ajouter un poste (§13/§14) — récurrent (frequency != ONCE) ou ponctuel, backfill immédiat sur les échéances existantes si récurrent. */
export const addFinancialPlanItem = (planId: string, data: { label: string; expectedAmount?: string; frequency?: RecurrenceFrequency }): Promise<FinancialPlanItemApi> =>
  apiFetch(`/financial-plans/${planId}/items`, { method: 'POST', body: data });

export const addFinancialPlanDeadline = (planId: string, data: { label: string; dueDate: string; amount: string }) =>
  apiFetch(`/financial-plans/${planId}/deadlines`, { method: 'POST', body: data });

/** "Détail d'une échéance" (§12) — ajoute/ajuste le montant d'un poste pour CETTE échéance précisément. */
export const addItemToDeadline = (deadlineId: string, data: { itemId: string; amount: string }) =>
  apiFetch(`/financial-plans/deadlines/${deadlineId}/items`, { method: 'POST', body: data });

/** "Marquer comme payée" (§12) — réalise en bloc toutes les lignes encore prévues de cette échéance. */
export const markDeadlinePaid = (deadlineId: string) => apiFetch(`/financial-plans/deadlines/${deadlineId}/mark-paid`, { method: 'POST' });

// ---------- Objectifs simples (§16-17) ----------
export interface GoalApi {
  id: string;
  accountId: string | null;
  subaccountId: string | null;
  targetAmount: number;
  targetDate: string | null;
  label: string | null;
  current: number;
  percent: number;
}

export const listGoals = (): Promise<GoalApi[]> => apiFetch('/goals');

export const createGoal = (data: { accountId?: string; subaccountId?: string; targetAmount: string; targetDate?: string; label?: string }): Promise<GoalApi> =>
  apiFetch('/goals', { method: 'POST', body: data });

export const deleteGoal = (id: string) => apiFetch(`/goals/${id}`, { method: 'DELETE' });

// ---------- "À faire" (vue opérationnelle du Planning — jamais un second moteur financier) ----------
export interface TodoActionApi {
  plannedOperationId: string;
  kind: 'EXPENSE' | 'SAVINGS_CONTRIBUTION';
  label: string;
  expectedAmount: number;
  /** "Déjà payé" cumulé — null tant que rien n'est payé. */
  realizedAmount: number | null;
  /** = expectedAmount - (realizedAmount ?? 0) — précalculé côté serveur, jamais recalculé côté mobile. */
  remaining: number;
  expectedDate: string;
  sourceAccountId: string | null;
  sourceSubaccountId: string | null;
  destinationAccountId: string | null;
  destinationSubaccountId: string | null;
  recurrenceRuleId: string | null;
  categoryId: string | null;
  /** RESPONSABLE ≠ SOURCE — null = "Responsable à définir" (reste visible dans "Tous", jamais masqué). */
  responsibleMemberId: string | null;
  status: 'PENDING' | 'REALIZED';
  /** PENDING dont expectedDate est déjà passée. */
  late: boolean;
}

export interface TodoListApi {
  month: string;
  pending: TodoActionApi[];
  done: TodoActionApi[];
  /** = pending.length — "N actions restantes", jamais une somme de paiements. */
  pendingCount: number;
  /** Somme des RESTES des actions encore à faire (jamais des montants prévus initiaux). */
  totalRemaining: number;
}

/** monthsOffset omis = mois courant (aussi l'appel utilisé pour le badge de la barre de navigation, toujours tous responsables confondus). */
export const getTodo = (monthsOffset?: number): Promise<TodoListApi> =>
  apiFetch(`/todo${monthsOffset !== undefined ? `?monthsOffset=${monthsOffset}` : ''}`);
