import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { resolveFallbackCategoryId } from '../../categories/categories.service';

type TxClient = Prisma.TransactionClient;
type Kind = 'EXPENSE' | 'INCOME' | 'TRANSFER' | 'SAVINGS_CONTRIBUTION' | 'MEDICAL_REIMBURSEMENT' | 'OPENING_BALANCE';
type FinancedFrom = 'DIRECT' | 'SUBACCOUNT';
type BudgetImpact = 'NORMAL' | 'ALREADY_FUNDED' | 'EXCLUDED';

export interface OperationShape {
  sourceAccountId?: string | null;
  sourceSubaccountId?: string | null;
  destinationAccountId?: string | null;
  destinationSubaccountId?: string | null;
}

export interface LedgerLeg {
  accountId: string;
  subaccountId: string | null;
  amount: Prisma.Decimal;
  affectsAccountBalance: boolean;
}

type FieldRule = 'required' | 'forbidden' | 'optional';

// Tableau de contraintes par kind (cf. rapport de reset — schéma V3.1 §invariants).
const SHAPE_RULES: Record<Kind, { sourceAccount: FieldRule; sourceSubaccount: FieldRule; destinationAccount: FieldRule; destinationSubaccount: FieldRule }> = {
  EXPENSE: { sourceAccount: 'required', sourceSubaccount: 'optional', destinationAccount: 'forbidden', destinationSubaccount: 'forbidden' },
  INCOME: { sourceAccount: 'forbidden', sourceSubaccount: 'forbidden', destinationAccount: 'required', destinationSubaccount: 'optional' },
  SAVINGS_CONTRIBUTION: { sourceAccount: 'required', sourceSubaccount: 'optional', destinationAccount: 'required', destinationSubaccount: 'optional' },
  TRANSFER: { sourceAccount: 'required', sourceSubaccount: 'forbidden', destinationAccount: 'required', destinationSubaccount: 'forbidden' },
  MEDICAL_REIMBURSEMENT: { sourceAccount: 'forbidden', sourceSubaccount: 'forbidden', destinationAccount: 'required', destinationSubaccount: 'optional' },
  OPENING_BALANCE: { sourceAccount: 'forbidden', sourceSubaccount: 'forbidden', destinationAccount: 'required', destinationSubaccount: 'optional' },
};

/** Vérifie le tableau de contraintes source/destination par kind — REFUSE toute forme invalide. */
export function validateOperationShape(kind: Kind, shape: OperationShape): void {
  const rules = SHAPE_RULES[kind];
  const check = (label: string, rule: FieldRule, value: string | null | undefined) => {
    if (rule === 'required' && !value) throw new BadRequestException(`${kind} : ${label} est obligatoire`);
    if (rule === 'forbidden' && value) throw new BadRequestException(`${kind} : ${label} est interdit`);
  };
  check('source_account_id', rules.sourceAccount, shape.sourceAccountId);
  check('source_subaccount_id', rules.sourceSubaccount, shape.sourceSubaccountId);
  check('destination_account_id', rules.destinationAccount, shape.destinationAccountId);
  check('destination_subaccount_id', rules.destinationSubaccount, shape.destinationSubaccountId);
}

/**
 * Détermine financed_from/budget_impact par défaut à partir du kind et de la
 * présence de source_subaccount_id — jamais saisi manuellement par le client.
 */
export function deriveFinancedFromAndBudgetImpact(kind: Kind, shape: OperationShape): { financedFrom: FinancedFrom | null; budgetImpact: BudgetImpact } {
  switch (kind) {
    case 'EXPENSE':
    case 'SAVINGS_CONTRIBUTION':
      return shape.sourceSubaccountId
        ? { financedFrom: 'SUBACCOUNT', budgetImpact: 'ALREADY_FUNDED' }
        : { financedFrom: 'DIRECT', budgetImpact: 'NORMAL' };
    case 'INCOME':
      return { financedFrom: null, budgetImpact: 'NORMAL' };
    case 'TRANSFER':
    case 'MEDICAL_REIMBURSEMENT':
    case 'OPENING_BALANCE':
      return { financedFrom: null, budgetImpact: 'EXCLUDED' };
  }
}

/**
 * Construit les écritures ledger pour une opération — cf. les 10 exemples
 * chiffrés validés (rapport de reset). "Non affecté" n'est jamais une ligne
 * du ledger : une réallocation pure non_affecté <-> sous-compte (même compte,
 * un seul côté avec sous-compte) ne produit qu'UNE écriture, jamais deux.
 */
export function buildLedgerLegs(kind: Kind, shape: OperationShape, amount: Prisma.Decimal): LedgerLeg[] {
  const { sourceAccountId, sourceSubaccountId, destinationAccountId, destinationSubaccountId } = shape;

  switch (kind) {
    case 'EXPENSE':
      return [{ accountId: sourceAccountId!, subaccountId: sourceSubaccountId ?? null, amount: amount.neg(), affectsAccountBalance: true }];

    case 'INCOME':
    case 'MEDICAL_REIMBURSEMENT':
    case 'OPENING_BALANCE': {
      if (destinationSubaccountId) {
        // OPENING_BALANCE d'un sous-compte = pure allocation de fonds déjà présents
        // dans le compte (jamais un ajout de fonds) -> affects_account_balance=false.
        // INCOME/MEDICAL_REIMBURSEMENT directement dans un sous-compte = argent
        // réellement nouveau, aussitôt fléché -> une seule écriture combinée true.
        return [{ accountId: destinationAccountId!, subaccountId: destinationSubaccountId, amount, affectsAccountBalance: kind !== 'OPENING_BALANCE' }];
      }
      return [{ accountId: destinationAccountId!, subaccountId: null, amount, affectsAccountBalance: true }];
    }

    case 'TRANSFER':
      return [
        { accountId: sourceAccountId!, subaccountId: null, amount: amount.neg(), affectsAccountBalance: true },
        { accountId: destinationAccountId!, subaccountId: null, amount, affectsAccountBalance: true },
      ];

    case 'SAVINGS_CONTRIBUTION': {
      const sameAccount = !!sourceAccountId && !!destinationAccountId && sourceAccountId === destinationAccountId;

      // Réallocation pure au sein du même compte : un seul côté porte un
      // sous-compte, l'autre est le non-affecté (jamais matérialisé) -> 1 écriture.
      if (sameAccount && !!sourceSubaccountId !== !!destinationSubaccountId) {
        if (sourceSubaccountId) {
          return [{ accountId: sourceAccountId!, subaccountId: sourceSubaccountId, amount: amount.neg(), affectsAccountBalance: false }];
        }
        return [{ accountId: destinationAccountId!, subaccountId: destinationSubaccountId!, amount, affectsAccountBalance: false }];
      }

      const legs: LedgerLeg[] = [];
      if (sourceSubaccountId) {
        legs.push({ accountId: sourceAccountId!, subaccountId: sourceSubaccountId, amount: amount.neg(), affectsAccountBalance: !sameAccount });
      } else {
        legs.push({ accountId: sourceAccountId!, subaccountId: null, amount: amount.neg(), affectsAccountBalance: true });
      }
      if (destinationSubaccountId) {
        if (sameAccount) {
          legs.push({ accountId: destinationAccountId!, subaccountId: destinationSubaccountId, amount, affectsAccountBalance: false });
        } else {
          legs.push({ accountId: destinationAccountId!, subaccountId: null, amount, affectsAccountBalance: true });
          legs.push({ accountId: destinationAccountId!, subaccountId: destinationSubaccountId, amount, affectsAccountBalance: false });
        }
      } else {
        legs.push({ accountId: destinationAccountId!, subaccountId: null, amount, affectsAccountBalance: true });
      }
      return legs;
    }
  }
}

/** Un renversement produit l'exact inverse des écritures de l'opération d'origine. */
export function negateLegs(legs: LedgerLeg[]): LedgerLeg[] {
  return legs.map((leg) => ({ ...leg, amount: leg.amount.neg() }));
}

export async function assertSubaccountBelongsToAccount(tx: TxClient, subaccountId: string, accountId: string): Promise<void> {
  const subaccount = await tx.subaccount.findUnique({ where: { id: subaccountId }, select: { accountId: true } });
  if (!subaccount || subaccount.accountId !== accountId) {
    throw new BadRequestException('Le sous-compte ne correspond pas au compte indiqué');
  }
}

/** Verrouille les lignes account (FOR UPDATE), triées par id pour éviter tout deadlock entre transactions concurrentes. */
export async function lockAccounts(tx: TxClient, accountIds: string[]): Promise<void> {
  const unique = Array.from(new Set(accountIds)).sort();
  if (unique.length === 0) return;
  await tx.$queryRaw`SELECT id FROM "account" WHERE id = ANY(${unique}) ORDER BY id FOR UPDATE`;
}

export async function computeAccountBalance(tx: TxClient, accountId: string): Promise<Prisma.Decimal> {
  const result = await tx.ledgerEntry.aggregate({
    where: { accountId, affectsAccountBalance: true },
    _sum: { amount: true },
  });
  return result._sum.amount ?? new Prisma.Decimal(0);
}

export async function computeSubaccountBalance(tx: TxClient, subaccountId: string): Promise<Prisma.Decimal> {
  const result = await tx.ledgerEntry.aggregate({
    where: { subaccountId },
    _sum: { amount: true },
  });
  return result._sum.amount ?? new Prisma.Decimal(0);
}

export async function computeNonAffecte(tx: TxClient, accountId: string): Promise<Prisma.Decimal> {
  const [balance, subaccounts] = await Promise.all([
    computeAccountBalance(tx, accountId),
    tx.subaccount.findMany({ where: { accountId }, select: { id: true } }),
  ]);
  let allocated = new Prisma.Decimal(0);
  for (const sub of subaccounts) {
    allocated = allocated.add(await computeSubaccountBalance(tx, sub.id));
  }
  return balance.sub(allocated);
}

/** Affiche un montant sans décimales inutiles (50 plutôt que 50.00, mais 49.5 conservé). */
export function formatMontant(d: Prisma.Decimal): string {
  const n = d.toNumber();
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

/**
 * Autorisations ponctuelles d'une opération, au-delà des règles par défaut.
 * `negativeSubaccountIds` : enveloppes qui PEUVENT devenir négatives du fait de
 * CETTE opération — uniquement la source d'une dépense réelle (EXPENSE non
 * renversée), cf. insertFinancialOperation. Jamais un mouvement interne
 * (enveloppe -> enveloppe / non-affecté), jamais un transfert vers un autre
 * compte : ceux-là restent limités au solde positif de l'enveloppe source.
 */
export interface InvariantOptions {
  negativeSubaccountIds?: ReadonlySet<string>;
}

/** Variation que ces écritures apportent au solde d'un compte (écritures qui touchent réellement son solde). */
function accountBalanceDelta(legs: LedgerLeg[], accountId: string): Prisma.Decimal {
  return legs
    .filter((leg) => leg.accountId === accountId && leg.affectsAccountBalance)
    .reduce((sum, leg) => sum.add(leg.amount), new Prisma.Decimal(0));
}

/**
 * Doit être appelé APRÈS insertion des écritures (dans la même transaction), après
 * lockAccounts() — le verrou FOR UPDATE sur les comptes garantit que deux
 * opérations simultanées sur un même compte sont vérifiées l'une après l'autre,
 * chacune voyant l'autre : aucun contournement possible par la concurrence.
 *
 * Règles vérifiées, dans cet ordre, pour chaque compte / enveloppe touché :
 * 1. Non-affecté >= 0 : une dépense directe (sans enveloppe), un transfert ou
 *    une allocation vers une enveloppe ne consomme jamais l'argent déjà
 *    affecté aux enveloppes (message « Montant disponible insuffisant »,
 *    inchangé). Une dépense SUR une enveloppe ne change jamais le
 *    non-affecté, donc n'est jamais bloquée par cette règle.
 * 2. Solde global du compte >= 0 après toute opération qui le diminue — la
 *    règle qui borne réellement une dépense sur une enveloppe (non-affecté
 *    >= 0 et enveloppes >= 0 ne suffisent plus à le garantir dès qu'une
 *    enveloppe peut être négative).
 * 3. Enveloppe >= 0 après toute opération qui la diminue, SAUF si elle figure
 *    dans `negativeSubaccountIds` (dépense réelle). Une opération qui
 *    n'abaisse pas une enveloppe déjà négative (revenu, réallocation vers
 *    elle, annulation de dépense) n'est jamais refusée à cause de ce déficit.
 *
 * Reçoit les legs déjà construits (plutôt que de simples listes d'ids) pour
 * produire, en cas de refus, un message indiquant le montant RÉELLEMENT
 * disponible.
 */
export async function assertInvariants(tx: TxClient, legs: LedgerLeg[], options: InvariantOptions = {}): Promise<void> {
  const affectedAccountIds = Array.from(new Set(legs.map((leg) => leg.accountId)));
  for (const accountId of affectedAccountIds) {
    const nonAffecte = await computeNonAffecte(tx, accountId);
    if (nonAffecte.isNegative()) {
      // Part de ce prélèvement qui a réellement consommé le non-affecté de CE
      // compte (ΔnonAffecté = Δbalance - Δalloué par leg — vrai aussi bien pour
      // une dépense directe que pour une allocation vers un sous-compte) :
      // permet de reconstituer le disponible AVANT l'opération refusée
      // (nonAffecté après + montant prélevé), pour un message parlant plutôt
      // qu'un simple rejet technique. Pure reconstruction d'affichage — ne
      // change rien à l'invariant vérifié ci-dessus.
      const delta = legs
        .filter((leg) => leg.accountId === accountId)
        .reduce((sum, leg) => {
          const balanceContribution = leg.affectsAccountBalance ? leg.amount : new Prisma.Decimal(0);
          const allocatedContribution = leg.subaccountId ? leg.amount : new Prisma.Decimal(0);
          return sum.add(balanceContribution).sub(allocatedContribution);
        }, new Prisma.Decimal(0));
      const requested = delta.isNegative() ? delta.neg() : new Prisma.Decimal(0);
      const availableBefore = nonAffecte.add(requested);
      const available = availableBefore.isNegative() ? new Prisma.Decimal(0) : availableBefore;
      // Compte sans enveloppe : jamais de mention d'enveloppes dans le message
      // (même règle métier, seul le texte change).
      const hasSubaccounts = (await tx.subaccount.count({ where: { accountId } })) > 0;
      throw new BadRequestException(
        hasSubaccounts
          ? `Montant disponible insuffisant. ${formatMontant(available)} DH sont disponibles sur ce compte, le reste du solde étant affecté à vos enveloppes. Pour utiliser l'argent d'une enveloppe, sélectionnez cette enveloppe comme source de l'opération.`
          : `Montant disponible insuffisant. ${formatMontant(available)} DH sont disponibles sur ce compte.`,
      );
    }
  }

  for (const accountId of affectedAccountIds) {
    const delta = accountBalanceDelta(legs, accountId);
    if (!delta.isNegative()) continue;
    const balance = await computeAccountBalance(tx, accountId);
    if (balance.isNegative()) {
      const account = await tx.account.findUnique({ where: { id: accountId }, select: { name: true } });
      const before = balance.sub(delta);
      const name = account?.name ? ` « ${account.name} »` : '';
      throw new BadRequestException(
        `Opération refusée : le solde du compte${name} deviendrait négatif (${formatMontant(balance)} DH). Solde actuel du compte : ${formatMontant(before.isNegative() ? new Prisma.Decimal(0) : before)} DH.`,
      );
    }
  }

  const affectedSubaccountIds = Array.from(new Set(legs.map((leg) => leg.subaccountId).filter((x): x is string => !!x)));
  for (const subaccountId of affectedSubaccountIds) {
    if (options.negativeSubaccountIds?.has(subaccountId)) continue;
    const delta = legs.filter((leg) => leg.subaccountId === subaccountId).reduce((sum, leg) => sum.add(leg.amount), new Prisma.Decimal(0));
    if (!delta.isNegative()) continue;
    const balance = await computeSubaccountBalance(tx, subaccountId);
    if (balance.isNegative()) {
      const before = balance.sub(delta);
      throw new BadRequestException(
        `Solde insuffisant sur cette enveloppe : ${formatMontant(before.isNegative() ? new Prisma.Decimal(0) : before)} DH disponibles. Seule une dépense peut rendre une enveloppe négative ; un versement ou un transfert reste limité à son solde positif.`,
      );
    }
  }
}

export function effectiveAmount(op: { amount: Prisma.Decimal; reversalOfOperationId: string | null }): Prisma.Decimal {
  return op.reversalOfOperationId ? op.amount.neg() : op.amount;
}

/**
 * Montant déjà payé cumulé sur UNE échéance (paiements partiels + éventuel
 * paiement final, net des renversements) — SEUL calcul partagé par
 * PlannedOperationsService#update/realize/partialRealize ET
 * RecurrenceRulesService#update (édition "cette échéance et les suivantes"
 * quand le pivot est déjà payé) : jamais un second calcul dupliqué.
 */
export async function computePlannedOperationAlreadyPaid(tx: TxClient, plannedOperationId: string): Promise<Prisma.Decimal> {
  const realizations = await tx.financialOperation.findMany({ where: { plannedOperationId } });
  return realizations.reduce((sum, op) => sum.add(effectiveAmount(op)), new Prisma.Decimal(0));
}

/** Message EXACT requis (lot "refonte Planning/À faire" §23) — un montant prévu ne peut jamais descendre sous ce qui a déjà été payé. */
export function alreadyPaidGuardMessage(alreadyPaid: Prisma.Decimal): string {
  return `${formatMontant(alreadyPaid)} DH ont déjà été payés. Annulez ou corrigez d'abord les paiements existants pour réduire l'échéance sous ce montant.`;
}

export interface InsertOperationParams {
  householdId: string;
  createdByUserId: string;
  kind: Kind;
  label: string;
  date: Date;
  amount: Prisma.Decimal;
  categoryId?: string | null;
  sourceAccountId?: string | null;
  sourceSubaccountId?: string | null;
  destinationAccountId?: string | null;
  destinationSubaccountId?: string | null;
  reversalOfOperationId?: string | null;
  reversalReason?: string | null;
  /** "Modifier" une opération réalisée (§4) : pointe vers l'opération ORIGINALE
   * (pas vers son reversal) pour garder une chaîne d'audit explicite en base. */
  correctionOfOperationId?: string | null;
  /**
   * "Afficher dans le Planning" (lot dépense ponctuelle) — par défaut true
   * (comportement historique inchangé). false retire UNIQUEMENT cette
   * opération de l'agrégation Planning (planning.util.ts) : le ledger, les
   * soldes et l'historique de compte restent exactement les mêmes.
   */
  includeInPlanning?: boolean;
  /**
   * Lot "paiements partiels successifs" : pose le lien vers l'échéance
   * d'origine sur CETTE opération réelle (un paiement partiel, le paiement
   * final, ou le renversement d'un paiement) — jamais vers planned.
   * realizedOperationId, qui reste réservé à la SEULE opération de clôture
   * finale. Permet à planning.util.ts de retrouver TOUS les paiements d'une
   * même échéance pour calculer "déjà payé"/"reste" sans muter expectedAmount.
   */
  plannedOperationId?: string | null;
}

/**
 * Contre-écriture d'annulation FIDÈLE d'un revenu versé dans une enveloppe :
 * même nature (INCOME / MEDICAL_REIMBURSEMENT), même montant, même compte et
 * même enveloppe de destination que l'opération d'origine, et aucune autre
 * annulation déjà enregistrée pour elle. Toute autre forme (montant ou
 * enveloppe différents, autre nature, second renversement) ne bénéficie
 * jamais de l'exception : elle reste soumise aux règles strictes.
 */
async function isFaithfulIncomeReversal(
  tx: TxClient,
  original: { id: string; kind: string; amount: Prisma.Decimal; destinationAccountId: string | null; destinationSubaccountId: string | null },
  params: InsertOperationParams,
): Promise<boolean> {
  if (original.kind !== 'INCOME' && original.kind !== 'MEDICAL_REIMBURSEMENT') return false;
  if (params.kind !== original.kind) return false;
  if (!original.destinationSubaccountId || original.destinationSubaccountId !== params.destinationSubaccountId) return false;
  if (original.destinationAccountId !== params.destinationAccountId) return false;
  if (!original.amount.equals(params.amount)) return false;
  const previousReversals = await tx.financialOperation.count({ where: { reversalOfOperationId: original.id } });
  // La contre-écriture courante est déjà insérée : elle doit être la seule.
  return previousReversals === 1;
}

/**
 * Cœur transactionnel partagé : valide la forme, verrouille les comptes concernés,
 * construit les écritures ledger, insère opération + écritures, vérifie les
 * invariants. Prend un `tx` déjà ouvert (jamais son propre $transaction) afin de
 * rester composable depuis PlannedOperationsService#realize (même transaction que
 * la mise à jour de statut planned_operation -> REALIZED).
 */
export async function insertFinancialOperation(tx: TxClient, params: InsertOperationParams) {
  const shape: OperationShape = {
    sourceAccountId: params.sourceAccountId ?? null,
    sourceSubaccountId: params.sourceSubaccountId ?? null,
    destinationAccountId: params.destinationAccountId ?? null,
    destinationSubaccountId: params.destinationSubaccountId ?? null,
  };
  validateOperationShape(params.kind, shape);

  if (params.amount.lte(0)) throw new BadRequestException('Le montant doit être strictement positif');

  let reversedOriginal: Awaited<ReturnType<TxClient['financialOperation']['findUnique']>> = null;
  if (params.reversalOfOperationId) {
    const original = await tx.financialOperation.findUnique({ where: { id: params.reversalOfOperationId } });
    if (!original || original.householdId !== params.householdId) throw new NotFoundException('Opération à annuler introuvable');
    if (original.reversalOfOperationId) throw new BadRequestException("Impossible d'annuler une opération qui est elle-même un renversement");
    reversedOriginal = original;
  }

  if (params.sourceSubaccountId) await assertSubaccountBelongsToAccount(tx, params.sourceSubaccountId, params.sourceAccountId!);
  if (params.destinationSubaccountId) await assertSubaccountBelongsToAccount(tx, params.destinationSubaccountId, params.destinationAccountId!);

  // "Autres" obligatoire (Checkpoint 3) : une dépense non planifiée créée sans
  // catégorie (ex. "Aspirateur 2500 DH") tombe automatiquement dans "Autres" —
  // jamais de catégorie null qui échapperait à l'agrégation du Planning.
  let categoryId = params.categoryId ?? null;
  if (params.kind === 'EXPENSE' && !categoryId) {
    categoryId = await resolveFallbackCategoryId(tx, params.householdId);
  }

  const affectedAccountIds = [params.sourceAccountId, params.destinationAccountId].filter((x): x is string => !!x);
  await lockAccounts(tx, affectedAccountIds);

  const { financedFrom, budgetImpact } = deriveFinancedFromAndBudgetImpact(params.kind, shape);
  let legs = buildLedgerLegs(params.kind, shape, params.amount);
  if (params.reversalOfOperationId) legs = negateLegs(legs);

  const operation = await tx.financialOperation.create({
    data: {
      householdId: params.householdId,
      kind: params.kind,
      label: params.label,
      date: params.date,
      amount: params.amount,
      categoryId: categoryId ?? undefined,
      sourceAccountId: params.sourceAccountId ?? undefined,
      sourceSubaccountId: params.sourceSubaccountId ?? undefined,
      destinationAccountId: params.destinationAccountId ?? undefined,
      destinationSubaccountId: params.destinationSubaccountId ?? undefined,
      financedFrom: financedFrom ?? undefined,
      budgetImpact,
      reversalOfOperationId: params.reversalOfOperationId ?? undefined,
      reversalReason: params.reversalReason ?? undefined,
      correctionOfOperationId: params.correctionOfOperationId ?? undefined,
      includeInPlanning: params.includeInPlanning ?? true,
      plannedOperationId: params.plannedOperationId ?? undefined,
      createdByUserId: params.createdByUserId,
    },
  });

  await tx.ledgerEntry.createMany({
    data: legs.map((leg) => ({
      financialOperationId: operation.id,
      accountId: leg.accountId,
      subaccountId: leg.subaccountId,
      amount: leg.amount,
      affectsAccountBalance: leg.affectsAccountBalance,
    })),
  });

  // Enveloppes autorisées à devenir négatives du fait de CETTE opération — le
  // solde global du compte restant, lui, toujours >= 0 (assertInvariants) :
  // - la source d'une dépense réelle (EXPENSE non renversée) ;
  // - l'enveloppe d'un revenu (INCOME / MEDICAL_REIMBURSEMENT) dont on
  //   enregistre la contre-écriture d'annulation, et seulement si elle est
  //   l'exact inverse du revenu d'origine (cf. isFaithfulIncomeReversal).
  // Jamais un versement, une réaffectation interne ou un transfert (D2/D3),
  // jamais un solde d'ouverture (simple allocation de fonds déjà présents).
  const negativeSubaccountIds = new Set<string>();
  if (params.kind === 'EXPENSE' && !params.reversalOfOperationId && params.sourceSubaccountId) {
    negativeSubaccountIds.add(params.sourceSubaccountId);
  }
  if (reversedOriginal && params.destinationSubaccountId && (await isFaithfulIncomeReversal(tx, reversedOriginal, params))) {
    negativeSubaccountIds.add(params.destinationSubaccountId);
  }
  await assertInvariants(tx, legs, { negativeSubaccountIds });

  return operation;
}
