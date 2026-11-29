import request from 'supertest';
import { INestApplication } from '@nestjs/common';
import { createTestApp } from './setup-app';
import { FakeMailer } from './support/fake-mailer';
import { signupVerified } from './support/signup';
import { MailerService } from '../src/auth/mailer.service';

/**
 * Enveloppes à solde négatif — règle métier définitive :
 * - une enveloppe peut devenir négative à la suite d'une DÉPENSE réelle, tant
 *   que le solde global du compte reste >= 0 ;
 * - une dépense directe (sans enveloppe) reste limitée au non-affecté (D1) ;
 * - un mouvement interne (enveloppe -> enveloppe / non-affecté) reste limité
 *   au solde positif de l'enveloppe source (D2) ;
 * - un versement d'une enveloppe vers un autre compte ne rend jamais
 *   l'enveloppe source négative (D3) ;
 * - corrections/annulations : cohérence du ledger + contrôle du solde global ;
 * - Planning : une enveloppe négative = 0 DH de provision pour la couverture,
 *   sans jamais empêcher la réalisation volontaire d'une échéance.
 */
describe('Finance Maison — enveloppes à solde négatif', () => {
  let app: INestApplication;
  let http: request.Agent;
  let mailer: FakeMailer;
  let counter = 0;

  beforeAll(async () => {
    mailer = new FakeMailer();
    app = await createTestApp((builder) => builder.overrideProvider(MailerService).useValue(mailer));
    http = request.agent(app.getHttpServer());
  });

  afterAll(async () => {
    await app.close();
  });

  const today = () => new Date().toISOString().slice(0, 10);
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function freshHousehold(): Promise<string> {
    counter += 1;
    const email = `enveloppes-negatives-${counter}-${Date.now()}@test.local`;
    const token = await signupVerified(http, mailer, email, '482913', 'Test', `User${counter}`);
    const res = await http.post('/households').set(auth(token)).send({ name: `Foyer ${counter}` }).expect(201);
    return res.body.accessToken as string;
  }

  async function createAccount(token: string, name: string, openingBalance?: number) {
    const res = await http.post('/accounts').set(auth(token)).send({ name, openingBalance: openingBalance?.toString() }).expect(201);
    return res.body;
  }

  async function createSubaccount(token: string, accountId: string, name: string, initialAllocation?: number) {
    const res = await http
      .post('/accounts/subaccounts')
      .set(auth(token))
      .send({ accountId, name, initialAllocation: initialAllocation?.toString() })
      .expect(201);
    return res.body;
  }

  async function getAccount(token: string, id: string) {
    const res = await http.get(`/accounts/${id}`).set(auth(token)).expect(200);
    return res.body;
  }

  const subBalance = (account: any, subId: string) => account.subaccounts.find((s: any) => s.id === subId).balance;

  function expense(token: string, accountId: string, amount: string, subaccountId?: string) {
    return http
      .post('/financial-operations')
      .set(auth(token))
      .send({ kind: 'EXPENSE', label: 'Dépense', date: today(), amount, sourceAccountId: accountId, sourceSubaccountId: subaccountId });
  }

  /** Exemple de référence : compte 2 000 DH, enveloppe A 800 DH, enveloppe B 1 200 DH (non-affecté 0). */
  async function reference() {
    const token = await freshHousehold();
    const compte = await createAccount(token, 'Compte BP', 2000);
    const a = await createSubaccount(token, compte.id, 'Enveloppe A', 800);
    const b = await createSubaccount(token, compte.id, 'Enveloppe B', 1200);
    const start = await getAccount(token, compte.id);
    expect(start.balance).toBe(2000);
    expect(start.nonAffecte).toBe(0);
    return { token, compte, a, b };
  }

  describe('dépense sur une enveloppe', () => {
    it('cas 1 : 900 DH sur A (800) — autorisée, A = -100, B inchangée, compte 1 100, non-affecté inchangé', async () => {
      const { token, compte, a, b } = await reference();
      await expense(token, compte.id, '900', a.id).expect(201);

      const after = await getAccount(token, compte.id);
      expect(subBalance(after, a.id)).toBe(-100);
      expect(subBalance(after, b.id)).toBe(1200);
      expect(after.balance).toBe(1100);
      expect(after.nonAffecte).toBe(0);
    });

    it('cas 2 : 3 000 DH sur A — refusée (le compte deviendrait -1 000), rien n’est enregistré', async () => {
      const { token, compte, a, b } = await reference();
      const res = await expense(token, compte.id, '3000', a.id).expect(400);
      expect(res.body.message).toBe('Opération refusée : le solde du compte « Compte BP » deviendrait négatif (-1000 DH). Solde actuel du compte : 2000 DH.');

      const after = await getAccount(token, compte.id);
      expect(after.balance).toBe(2000);
      expect(subBalance(after, a.id)).toBe(800);
      expect(subBalance(after, b.id)).toBe(1200);
    });

    it('limite exacte : le compte peut tomber à 0 DH, jamais à -0,01 DH', async () => {
      const { token, compte, a } = await reference();
      await expense(token, compte.id, '2000.01', a.id).expect(400);
      await expense(token, compte.id, '2000', a.id).expect(201);
      const after = await getAccount(token, compte.id);
      expect(after.balance).toBe(0);
      expect(subBalance(after, a.id)).toBe(-1200);
      await expense(token, compte.id, '0.01', a.id).expect(400);
    });

    it('après le cas 1 : B (1 200) ne peut dépenser que ce que le compte contient encore (1 100)', async () => {
      const { token, compte, a, b } = await reference();
      await expense(token, compte.id, '900', a.id).expect(201);

      const refused = await expense(token, compte.id, '1200', b.id).expect(400);
      expect(refused.body.message).toMatch(/deviendrait négatif \(-100 DH\)/);

      await expense(token, compte.id, '1100', b.id).expect(201);
      const after = await getAccount(token, compte.id);
      expect(after.balance).toBe(0);
      expect(subBalance(after, a.id)).toBe(-100);
      expect(subBalance(after, b.id)).toBe(100);
    });

    it('une enveloppe déjà négative peut encore dépenser tant que le compte reste >= 0', async () => {
      const { token, compte, a } = await reference();
      await expense(token, compte.id, '900', a.id).expect(201);
      await expense(token, compte.id, '500', a.id).expect(201);
      const after = await getAccount(token, compte.id);
      expect(subBalance(after, a.id)).toBe(-600);
      expect(after.balance).toBe(600);
    });

    it('seules les enveloppes du compte concerné comptent : un autre compte bien approvisionné ne compense rien', async () => {
      const { token, compte, a } = await reference();
      const autre = await createAccount(token, 'Compte Épargne', 50000);
      await createSubaccount(token, autre.id, 'Grosse enveloppe', 40000);
      await expense(token, compte.id, '2500', a.id).expect(400);
      expect((await getAccount(token, compte.id)).balance).toBe(2000);
      expect((await getAccount(token, autre.id)).balance).toBe(50000);
    });

    it('enveloppe d’un autre compte comme source : toujours refusée', async () => {
      const { token, compte } = await reference();
      const autre = await createAccount(token, 'Compte Épargne', 5000);
      const etrangere = await createSubaccount(token, autre.id, 'Étrangère', 1000);
      await expense(token, compte.id, '100', etrangere.id).expect(400);
    });

    it('traçabilité : la dépense reste rattachée à l’enveloppe concernée (historique de l’enveloppe)', async () => {
      const { token, compte, a } = await reference();
      const op = await expense(token, compte.id, '900', a.id).expect(201);
      const history = await http.get(`/financial-operations?subaccountId=${a.id}`).set(auth(token)).expect(200);
      const line = history.body.find((o: any) => o.id === op.body.id);
      expect(line).toEqual(expect.objectContaining({ kind: 'EXPENSE', sourceAccountId: compte.id, sourceSubaccountId: a.id, amount: 900 }));
    });
  });

  describe('D1 — dépense directe (sans enveloppe) : limitée au non-affecté', () => {
    it('non-affecté 0 : refusée même si le compte a 2 000 DH', async () => {
      const { token, compte } = await reference();
      const res = await expense(token, compte.id, '500').expect(400);
      expect(res.body.message).toMatch(/Montant disponible insuffisant\. 0 DH sont disponibles/);
    });

    it('non-affecté 300 : 300 autorisés, 301 refusés ; une enveloppe négative ne crée jamais de non-affecté', async () => {
      const token = await freshHousehold();
      const compte = await createAccount(token, 'Compte', 2000);
      const a = await createSubaccount(token, compte.id, 'A', 800);
      await createSubaccount(token, compte.id, 'B', 900);
      await expense(token, compte.id, '900', a.id).expect(201); // A = -100
      const mid = await getAccount(token, compte.id);
      expect(mid.nonAffecte).toBe(300);
      await expense(token, compte.id, '301').expect(400);
      await expense(token, compte.id, '300').expect(201);
      expect((await getAccount(token, compte.id)).nonAffecte).toBe(0);
    });
  });

  describe('D2 — mouvements internes : limités au solde positif de l’enveloppe source', () => {
    function move(token: string, accountId: string, amount: string, from: string, to?: string) {
      return http.post('/financial-operations').set(auth(token)).send({
        kind: 'SAVINGS_CONTRIBUTION',
        label: 'Réaffectation',
        date: today(),
        amount,
        sourceAccountId: accountId,
        sourceSubaccountId: from,
        destinationAccountId: accountId,
        destinationSubaccountId: to,
      });
    }

    it('enveloppe -> enveloppe au-delà du solde : refusé ; dans la limite : autorisé', async () => {
      const { token, compte, a, b } = await reference();
      const res = await move(token, compte.id, '900', a.id, b.id).expect(400);
      expect(res.body.message).toMatch(/Solde insuffisant sur cette enveloppe : 800 DH disponibles/);
      await move(token, compte.id, '800', a.id, b.id).expect(201);
      const after = await getAccount(token, compte.id);
      expect(subBalance(after, a.id)).toBe(0);
      expect(subBalance(after, b.id)).toBe(2000);
    });

    it('enveloppe -> non-affecté au-delà du solde : refusé', async () => {
      const { token, compte, a } = await reference();
      await move(token, compte.id, '801', a.id).expect(400);
      await move(token, compte.id, '800', a.id).expect(201);
      expect((await getAccount(token, compte.id)).nonAffecte).toBe(800);
    });

    it('enveloppe négative : aucun mouvement interne possible depuis elle', async () => {
      const { token, compte, a, b } = await reference();
      await expense(token, compte.id, '900', a.id).expect(201); // A = -100
      const res = await move(token, compte.id, '1', a.id, b.id).expect(400);
      expect(res.body.message).toMatch(/0 DH disponibles/);
    });

    it('alimenter une enveloppe négative (revenu, réaffectation vers elle) reste toujours possible', async () => {
      const { token, compte, a, b } = await reference();
      await expense(token, compte.id, '900', a.id).expect(201); // A = -100
      await http
        .post('/financial-operations')
        .set(auth(token))
        .send({ kind: 'INCOME', label: 'Revenu', date: today(), amount: '50', destinationAccountId: compte.id, destinationSubaccountId: a.id })
        .expect(201);
      expect(subBalance(await getAccount(token, compte.id), a.id)).toBe(-50);
      await move(token, compte.id, '30', b.id, a.id).expect(201);
      const after = await getAccount(token, compte.id);
      expect(subBalance(after, a.id)).toBe(-20);
      expect(subBalance(after, b.id)).toBe(1170);
      expect(after.balance).toBe(1150);
    });
  });

  describe('D3 — versements et transferts entre comptes : jamais d’enveloppe source négative', () => {
    it('versement enveloppe -> autre compte au-delà du solde de l’enveloppe : refusé, même si le compte suffit', async () => {
      const { token, compte, a } = await reference();
      const epargne = await createAccount(token, 'Épargne', 0);
      const send = (amount: string) =>
        http.post('/financial-operations').set(auth(token)).send({
          kind: 'SAVINGS_CONTRIBUTION',
          label: 'Versement',
          date: today(),
          amount,
          sourceAccountId: compte.id,
          sourceSubaccountId: a.id,
          destinationAccountId: epargne.id,
        });
      const res = await send('900').expect(400);
      expect(res.body.message).toMatch(/Solde insuffisant sur cette enveloppe/);
      await send('800').expect(201);
      expect(subBalance(await getAccount(token, compte.id), a.id)).toBe(0);
      expect((await getAccount(token, epargne.id)).balance).toBe(800);
    });

    it('transfert de compte à compte : le compte source ne devient jamais négatif (message du non-affecté, inchangé)', async () => {
      const token = await freshHousehold();
      const source = await createAccount(token, 'Source', 1000);
      const dest = await createAccount(token, 'Destination', 0);
      const transfer = (amount: string) =>
        http
          .post('/financial-operations')
          .set(auth(token))
          .send({ kind: 'TRANSFER', label: 'Transfert', date: today(), amount, sourceAccountId: source.id, destinationAccountId: dest.id });
      const res = await transfer('1000.5').expect(400);
      expect(res.body.message).toMatch(/Montant disponible insuffisant\. 1000 DH sont disponibles/);
      await transfer('1000').expect(201);
      expect((await getAccount(token, source.id)).balance).toBe(0);
    });
  });

  describe('corrections et annulations', () => {
    it('corriger une dépense à la hausse : enveloppe négative acceptée si le compte reste >= 0', async () => {
      const { token, compte, a } = await reference();
      const op = await expense(token, compte.id, '500', a.id).expect(201);
      await http
        .post(`/financial-operations/${op.body.id}/correct`)
        .set(auth(token))
        .send({ label: 'Dépense corrigée', date: today(), amount: '900' })
        .expect(201);
      const after = await getAccount(token, compte.id);
      expect(subBalance(after, a.id)).toBe(-100);
      expect(after.balance).toBe(1100);
    });

    it('corriger une dépense au point de rendre le compte négatif : refusé, l’opération d’origine reste intacte', async () => {
      const { token, compte, a } = await reference();
      const op = await expense(token, compte.id, '500', a.id).expect(201);
      await http
        .post(`/financial-operations/${op.body.id}/correct`)
        .set(auth(token))
        .send({ label: 'Trop', date: today(), amount: '3000' })
        .expect(400);
      const after = await getAccount(token, compte.id);
      expect(subBalance(after, a.id)).toBe(300);
      expect(after.balance).toBe(1500);
      // Rollback complet : l'opération d'origine peut toujours être annulée/corrigée.
      await http.post(`/financial-operations/${op.body.id}/cancel`).set(auth(token)).send({}).expect(201);
    });

    it('annuler la dépense qui a rendu l’enveloppe négative : retour exact à l’état initial', async () => {
      const { token, compte, a, b } = await reference();
      const op = await expense(token, compte.id, '900', a.id).expect(201);
      await http.post(`/financial-operations/${op.body.id}/cancel`).set(auth(token)).send({}).expect(201);
      const after = await getAccount(token, compte.id);
      expect(subBalance(after, a.id)).toBe(800);
      expect(subBalance(after, b.id)).toBe(1200);
      expect(after.balance).toBe(2000);
    });

    it('annuler un revenu versé dans une enveloppe déjà dépensée : refusé (seule une dépense rend une enveloppe négative)', async () => {
      const token = await freshHousehold();
      const compte = await createAccount(token, 'Compte', 1000);
      const a = await createSubaccount(token, compte.id, 'A', 0);
      const income = await http
        .post('/financial-operations')
        .set(auth(token))
        .send({ kind: 'INCOME', label: 'Prime', date: today(), amount: '500', destinationAccountId: compte.id, destinationSubaccountId: a.id })
        .expect(201);
      await expense(token, compte.id, '400', a.id).expect(201); // A = 100
      const res = await http.post(`/financial-operations/${income.body.id}/cancel`).set(auth(token)).send({}).expect(400);
      expect(res.body.message).toMatch(/Solde insuffisant sur cette enveloppe : 100 DH disponibles/);
    });
  });

  describe('Planning : couverture budgétaire ≠ autorisation réelle de dépense', () => {
    it('enveloppe négative = 0 DH de provision (échéance non couverte), mais réalisation volontaire autorisée', async () => {
      const token = await freshHousehold();
      const compte = await createAccount(token, 'Compte', 2000);
      const a = await createSubaccount(token, compte.id, 'A', 800);
      await createSubaccount(token, compte.id, 'B', 1200);
      await expense(token, compte.id, '900', a.id).expect(201); // A = -100, compte 1 100
      const category = await http.post('/categories').set(auth(token)).send({ name: 'Courses' }).expect(201);

      const planned = await http
        .post('/planned-operations')
        .set(auth(token))
        .send({ kind: 'EXPENSE', label: 'Courses', expectedDate: today(), expectedAmount: '200', categoryId: category.body.id, sourceAccountId: compte.id, sourceSubaccountId: a.id })
        .expect(201);

      const planning = await http.get('/planning?months=3').set(auth(token)).expect(200);
      const synth = planning.body.synthese[planning.body.months[0]];
      expect(synth.couverte).toBe(false);
      expect(synth.aProvisionner).toBe(200); // provision de A = 0, jamais -100, jamais compensée par B

      await http.post(`/planned-operations/${planned.body.id}/realize`).set(auth(token)).send({ actualAmount: '200' }).expect(201);
      const after = await getAccount(token, compte.id);
      expect(subBalance(after, a.id)).toBe(-300);
      expect(after.balance).toBe(900);
    });

    it('paiement partiel d’une échéance sur une enveloppe négative : autorisé tant que le compte suffit, refusé au-delà', async () => {
      const { token, compte, a } = await reference();
      await expense(token, compte.id, '900', a.id).expect(201); // compte 1 100
      const planned = await http
        .post('/planned-operations')
        .set(auth(token))
        .send({ kind: 'EXPENSE', label: 'Loyer', expectedDate: today(), expectedAmount: '2000', sourceAccountId: compte.id, sourceSubaccountId: a.id })
        .expect(201);
      await http.post(`/planned-operations/${planned.body.id}/partial-realize`).set(auth(token)).send({ actualAmount: '1200' }).expect(400);
      await http.post(`/planned-operations/${planned.body.id}/partial-realize`).set(auth(token)).send({ actualAmount: '1000' }).expect(201);
      const after = await getAccount(token, compte.id);
      expect(after.balance).toBe(100);
      expect(subBalance(after, a.id)).toBe(-1100);
    });
  });

  describe('objectifs et plans financiers', () => {
    it('objectif sur une enveloppe négative : solde réel conservé, progression bornée à 0 %', async () => {
      const { token, compte, a } = await reference();
      await http.post('/goals').set(auth(token)).send({ subaccountId: a.id, targetAmount: '1000', label: 'Objectif A' }).expect(201);
      await expense(token, compte.id, '900', a.id).expect(201);
      const goals = await http.get('/goals').set(auth(token)).expect(200);
      const goal = goals.body.find((g: any) => g.subaccountId === a.id);
      expect(goal.current).toBe(-100);
      expect(goal.percent).toBe(0);
    });

    it('plan financier lié à une enveloppe négative : disponible actuel = solde réel (négatif), jamais masqué', async () => {
      const { token, compte, a } = await reference();
      const plan = await http.post('/financial-plans').set(auth(token)).send({ label: 'Rentrée', accountId: compte.id, subaccountId: a.id }).expect(201);
      await expense(token, compte.id, '900', a.id).expect(201);
      const detail = await http.get(`/financial-plans/${plan.body.id}`).set(auth(token)).expect(200);
      expect(detail.body.disponibleActuel).toBe(-100);
    });
  });

  it('concurrence : deux dépenses simultanées ne peuvent pas contourner le contrôle du solde global', async () => {
    const { token, compte, a, b } = await reference();
    const results = await Promise.all([expense(token, compte.id, '1500', a.id), expense(token, compte.id, '1500', b.id)]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 400]);
    const after = await getAccount(token, compte.id);
    expect(after.balance).toBe(500);
  });
});
