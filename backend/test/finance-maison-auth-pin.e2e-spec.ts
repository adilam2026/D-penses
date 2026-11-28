import request from 'supertest';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'node:crypto';
import { INestApplication, Logger } from '@nestjs/common';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { MailerService } from '../src/auth/mailer.service';
import { createTestApp } from './setup-app';
import { FakeMailer } from './support/fake-mailer';
import { signupVerified } from './support/signup';

/**
 * Code personnel (4 ou 6 chiffres) : transition des anciens mots de passe,
 * déverrouillage serveur, blocage progressif des tentatives, « Modifier mon
 * code », « Code oublié ? » et inscription directe avec un code.
 */
describe('Finance Maison — code personnel (4 ou 6 chiffres)', () => {
  let app: INestApplication;
  let http: request.Agent;
  let mailer: FakeMailer;
  let prisma: PrismaService;
  let seq = 0;
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const LEGACY_PASSWORD = '87654321';
  const PIN = '482913';
  const NEW_PIN = '730518';
  const SHORT_PIN = '4829';
  const SHORT_PIN_2 = '7391';

  beforeAll(async () => {
    mailer = new FakeMailer();
    app = await createTestApp((builder) => builder.overrideProvider(MailerService).useValue(mailer));
    http = request.agent(app.getHttpServer());
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
  });

  const uniqueEmail = (prefix: string) => `${prefix}-${Date.now()}-${++seq}@test.local`;

  /** Compte avec un code à 6 chiffres déjà défini. */
  async function pinUser(prefix = 'pin', firstName = 'Adil') {
    const email = uniqueEmail(prefix);
    await signupVerified(http, mailer, email, PIN, firstName, 'Test');
    return { email };
  }

  /** Compte existant AVANT cette évolution : ancien mot de passe numérique, pin_set_at NULL. */
  async function legacyUser(prefix = 'legacy', firstName = 'Lamiaa') {
    const { email } = await pinUser(prefix, firstName);
    await prisma.user.update({ where: { email }, data: { passwordHash: await bcrypt.hash(LEGACY_PASSWORD, 12), pinSetAt: null } });
    return { email };
  }

  const login = (email: string, password: string) => http.post('/auth/login').send({ email, password });

  describe('transition des anciens mots de passe', () => {
    it('ancien mot de passe accepté, mustSetPin=true, tout le reste répond 403 PIN_SETUP_REQUIRED', async () => {
      const { email } = await legacyUser();
      const res = await login(email, LEGACY_PASSWORD).expect(200);
      expect(res.body).toEqual(expect.objectContaining({ mustSetPin: true, user: expect.objectContaining({ firstName: 'Lamiaa' }) }));

      const blocked = await http.get('/me').set(bearer(res.body.accessToken)).expect(403);
      expect(blocked.body.code).toBe('PIN_SETUP_REQUIRED');
      const session = await http.get('/auth/session').set(bearer(res.body.accessToken)).expect(200);
      expect(session.body).toEqual({ userId: res.body.user.id, firstName: 'Lamiaa', email, mustSetPin: true });
    });

    it('création du code : ancien mot de passe revérifié, code haché, ancien mot de passe inutilisable, accès rétabli', async () => {
      const { email } = await legacyUser();
      const first = await login(email, LEGACY_PASSWORD).expect(200);

      await http.post('/auth/pin').set(bearer(first.body.accessToken)).send({ currentCredential: '11112222', newPin: NEW_PIN }).expect(401);
      const set = await http.post('/auth/pin').set(bearer(first.body.accessToken)).send({ currentCredential: LEGACY_PASSWORD, newPin: NEW_PIN }).expect(200);
      expect(set.body.mustSetPin).toBe(false);

      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      expect(user.pinSetAt).not.toBeNull();
      expect(user.passwordHash).not.toContain(NEW_PIN);
      expect(await bcrypt.compare(NEW_PIN, user.passwordHash)).toBe(true);

      await http.get('/me').set(bearer(set.body.accessToken)).expect(200);
      await login(email, LEGACY_PASSWORD).expect(401);
      const again = await login(email, NEW_PIN).expect(200);
      expect(again.body.mustSetPin).toBe(false);
    });

    it('utilisateur déjà connecté : sa session ne suffit pas, l’ancien mot de passe est exigé ; les autres sessions sont révoquées', async () => {
      const { email } = await legacyUser();
      const deviceA = await login(email, LEGACY_PASSWORD).expect(200);
      const deviceB = await login(email, LEGACY_PASSWORD).expect(200);

      await http.post('/auth/pin').set(bearer(deviceA.body.accessToken)).send({ newPin: NEW_PIN }).expect(400);
      const set = await http.post('/auth/pin').set(bearer(deviceA.body.accessToken)).send({ currentCredential: LEGACY_PASSWORD, newPin: NEW_PIN }).expect(200);

      await http.post('/auth/refresh').send({ refreshToken: deviceA.body.refreshToken }).expect(401);
      await http.post('/auth/refresh').send({ refreshToken: deviceB.body.refreshToken }).expect(401);
      await http.post('/auth/refresh').send({ refreshToken: set.body.refreshToken }).expect(200);
    });

    it('codes refusés : format autre que 4 ou 6 chiffres et codes triviaux (4 et 6 chiffres)', async () => {
      const { email } = await legacyUser();
      const { body } = await login(email, LEGACY_PASSWORD).expect(200);
      for (const newPin of ['123', '12345', '73051', '1234567', 'abcd', 'abcdef', '12 456']) {
        const res = await http.post('/auth/pin').set(bearer(body.accessToken)).send({ currentCredential: LEGACY_PASSWORD, newPin }).expect(400);
        expect(JSON.stringify(res.body.message)).toMatch(/4 ou 6 chiffres/);
      }
      for (const newPin of ['000000', '111111', '999999', '123456', '654321', '012345', '987654', '345678', '0000', '1111', '1234', '4321', '0123', '9876']) {
        const res = await http.post('/auth/pin').set(bearer(body.accessToken)).send({ currentCredential: LEGACY_PASSWORD, newPin }).expect(400);
        expect(res.body.message).toMatch(/trop simple/);
      }
      expect((await prisma.user.findUniqueOrThrow({ where: { email } })).pinSetAt).toBeNull();
    });

    it('transition vers un code à 4 chiffres : accepté, connexion et déverrouillage par ce code', async () => {
      const { email } = await legacyUser('legacy-4');
      const first = await login(email, LEGACY_PASSWORD).expect(200);
      const set = await http.post('/auth/pin').set(bearer(first.body.accessToken)).send({ currentCredential: LEGACY_PASSWORD, newPin: SHORT_PIN }).expect(200);
      expect(set.body.mustSetPin).toBe(false);
      await http.post('/auth/unlock').send({ refreshToken: set.body.refreshToken, pin: SHORT_PIN }).expect(200);
      await login(email, SHORT_PIN).expect(200);
      await login(email, LEGACY_PASSWORD).expect(401);
    });
  });

  describe('« Modifier mon code » (dans l’application, sans email)', () => {
    const verify = (accessToken: string, pin: string) => http.post('/auth/pin/verify').set(bearer(accessToken)).send({ pin });
    const change = (accessToken: string, currentCredential: string, newPin: string) =>
      http.post('/auth/pin').set(bearer(accessToken)).send({ currentCredential, newPin });

    it('vérification du code actuel côté serveur : bon code accepté, mauvais code refusé (INVALID_PIN), rien n’est modifié, aucun email', async () => {
      const { email } = await pinUser('change-verify');
      const { body } = await login(email, PIN).expect(200);
      const sentBefore = mailer.sentCodes.get(email);
      expect((await verify(body.accessToken, PIN).expect(200)).body).toEqual({ valid: true });
      expect((await verify(body.accessToken, '000001').expect(401)).body.code).toBe('INVALID_PIN');
      await verify('jeton-invalide', PIN).expect(401);
      expect(mailer.sentCodes.get(email)).toBe(sentBefore);
      expect(mailer.sentPurposes.get(email)).toBe('EMAIL_VERIFICATION');
      // La vérification seule ne change ni le code ni les sessions.
      await http.post('/auth/refresh').send({ refreshToken: body.refreshToken }).expect(200);
      await login(email, PIN).expect(200);
    });

    it('6 -> 4 chiffres : enregistré, ancien code inutilisable, autres sessions révoquées, nouvelle session SANS reconnexion', async () => {
      const { email } = await pinUser('change-6-4');
      const deviceA = await login(email, PIN).expect(200);
      const deviceB = await login(email, PIN).expect(200);
      const sentBefore = mailer.sentCodes.get(email);

      await verify(deviceA.body.accessToken, PIN).expect(200);
      const changed = await change(deviceA.body.accessToken, PIN, SHORT_PIN).expect(200);
      expect(changed.body).toEqual(expect.objectContaining({ mustSetPin: false, accessToken: expect.any(String), refreshToken: expect.any(String) }));

      // Nouvelle session immédiatement utilisable : aucune reconnexion ni email.
      await http.get('/me').set(bearer(changed.body.accessToken)).expect(200);
      expect(mailer.sentCodes.get(email)).toBe(sentBefore);
      expect(mailer.sentPurposes.get(email)).toBe('EMAIL_VERIFICATION');
      // Toutes les anciennes sessions (cet appareil compris) sont révoquées.
      for (const old of [deviceA, deviceB]) {
        expect((await http.post('/auth/refresh').send({ refreshToken: old.body.refreshToken }).expect(401)).body.code).toBe('SESSION_INVALID');
      }
      await login(email, PIN).expect(401);
      await login(email, SHORT_PIN).expect(200);
      await http.post('/auth/unlock').send({ refreshToken: changed.body.refreshToken, pin: SHORT_PIN }).expect(200);
    });

    it('4 -> 6 chiffres : enregistré, puis connexion et déverrouillage par le code à 6 chiffres', async () => {
      const email = uniqueEmail('change-4-6');
      await signupVerified(http, mailer, email, SHORT_PIN, 'Lamiaa', 'Test');
      const { body } = await login(email, SHORT_PIN).expect(200);
      await verify(body.accessToken, SHORT_PIN).expect(200);
      const changed = await change(body.accessToken, SHORT_PIN, NEW_PIN).expect(200);
      await login(email, SHORT_PIN).expect(401);
      await login(email, NEW_PIN).expect(200);
      await http.post('/auth/unlock').send({ refreshToken: changed.body.refreshToken, pin: NEW_PIN }).expect(200);
    });

    it('4 -> 4 chiffres (autre code) accepté', async () => {
      const email = uniqueEmail('change-4-4');
      await signupVerified(http, mailer, email, SHORT_PIN, 'Lamiaa', 'Test');
      const { body } = await login(email, SHORT_PIN).expect(200);
      await change(body.accessToken, SHORT_PIN, SHORT_PIN_2).expect(200);
      await login(email, SHORT_PIN_2).expect(200);
    });

    it('refus : code actuel faux (401), 5 chiffres, code trop simple ou identique à l’actuel (400) — le code reste inchangé', async () => {
      const { email } = await pinUser('change-refus');
      const { body } = await login(email, PIN).expect(200);
      expect((await change(body.accessToken, '000001', SHORT_PIN).expect(401)).body.code).toBe('INVALID_CREDENTIAL');
      await change(body.accessToken, PIN, '73051').expect(400);
      expect((await change(body.accessToken, PIN, '1234').expect(400)).body.message).toMatch(/trop simple/);
      expect((await change(body.accessToken, PIN, '111111').expect(400)).body.message).toMatch(/trop simple/);
      expect((await change(body.accessToken, PIN, PIN).expect(400)).body.message).toMatch(/différent/);
      // Rien n'a changé : l'ancien code fonctionne toujours, la session aussi.
      await login(email, PIN).expect(200);
      await http.post('/auth/refresh').send({ refreshToken: body.refreshToken }).expect(200);
    });

    it('tentatives incorrectes : vérification + changement comptent dans le même blocage que login/unlock', async () => {
      const { email } = await pinUser('change-lock');
      const { body } = await login(email, PIN).expect(200);
      for (let i = 0; i < 3; i++) await verify(body.accessToken, '000001').expect(401);
      for (let i = 0; i < 2; i++) await change(body.accessToken, '000001', SHORT_PIN).expect(401);
      // 5 échecs : même le bon code actuel est refusé pendant le blocage.
      expect((await verify(body.accessToken, PIN).expect(429)).body.code).toBe('TOO_MANY_ATTEMPTS');
      expect((await change(body.accessToken, PIN, SHORT_PIN).expect(429)).body.code).toBe('TOO_MANY_ATTEMPTS');
      await login(email, PIN).expect(429);
    });

    it('compte encore sur l’ancien mot de passe : vérification refusée (403 PIN_SETUP_REQUIRED, création du code d’abord)', async () => {
      const { email } = await legacyUser('change-legacy');
      const { body } = await login(email, LEGACY_PASSWORD).expect(200);
      expect((await verify(body.accessToken, LEGACY_PASSWORD).expect(403)).body.code).toBe('PIN_SETUP_REQUIRED');
    });
  });

  describe('déverrouillage serveur', () => {
    it('bon code : nouvelle paire de jetons, l’ancien refresh token est révoqué', async () => {
      const { email } = await pinUser();
      const { body } = await login(email, PIN).expect(200);
      const unlocked = await http.post('/auth/unlock').send({ refreshToken: body.refreshToken, pin: PIN }).expect(200);
      expect(unlocked.body).toEqual(expect.objectContaining({ mustSetPin: false, user: expect.objectContaining({ firstName: 'Adil' }) }));
      await http.post('/auth/refresh').send({ refreshToken: body.refreshToken }).expect(401);
      await http.get('/me').set(bearer(unlocked.body.accessToken)).expect(200);
    });

    it('mauvais code, code d’un AUTRE utilisateur, session révoquée : refusés', async () => {
      const adil = await pinUser('adil', 'Adil');
      const lamiaa = await pinUser('lamiaa', 'Lamiaa');
      await prisma.user.update({ where: { email: lamiaa.email }, data: { passwordHash: await bcrypt.hash(NEW_PIN, 12) } });
      const { body } = await login(adil.email, PIN).expect(200);

      expect((await http.post('/auth/unlock').send({ refreshToken: body.refreshToken, pin: '000001' }).expect(401)).body.code).toBe('INVALID_PIN');
      await http.post('/auth/unlock').send({ refreshToken: body.refreshToken, pin: NEW_PIN }).expect(401);

      await http.post('/auth/logout').send({ refreshToken: body.refreshToken }).expect(204);
      const revoked = await http.post('/auth/unlock').send({ refreshToken: body.refreshToken, pin: PIN }).expect(401);
      expect(revoked.body.code).toBe('SESSION_INVALID');
    });
  });

  describe('limitation des tentatives (par compte, en base)', () => {
    async function failTimes(email: string, n: number) {
      for (let i = 0; i < n; i++) await login(email, '000001').expect(401);
    }
    async function expireLock(email: string) {
      await prisma.user.update({ where: { email }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    }
    async function lockSeconds(email: string): Promise<number> {
      const res = await login(email, PIN).expect(429);
      expect(res.body.code).toBe('TOO_MANY_ATTEMPTS');
      return res.body.retryAfterSeconds as number;
    }

    it('5 échecs -> 1 min (même le bon code est refusé), puis 5, 15 et 30 min maximum', async () => {
      const { email } = await pinUser('lock');
      await failTimes(email, 4);
      await login(email, PIN).expect(200); // 4 échecs puis succès : remis à zéro
      await failTimes(email, 5);
      expect(await lockSeconds(email)).toBeGreaterThan(55);
      expect(await lockSeconds(email)).toBeLessThanOrEqual(60);

      const expected = [5 * 60, 15 * 60, 30 * 60, 30 * 60];
      for (const seconds of expected) {
        await expireLock(email);
        await failTimes(email, 5);
        const retry = await lockSeconds(email);
        expect(retry).toBeGreaterThan(seconds - 10);
        expect(retry).toBeLessThanOrEqual(seconds);
      }
    });

    it('un succès remet compteur et niveau à zéro', async () => {
      const { email } = await pinUser('lock-reset');
      await failTimes(email, 5);
      await expireLock(email);
      await login(email, PIN).expect(200);
      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      expect(user).toEqual(expect.objectContaining({ failedLoginCount: 0, lockLevel: 0, lockedUntil: null }));
    });

    it('compteur partagé login + unlock + changement de code ; blocage aussi appliqué au déverrouillage', async () => {
      const { email } = await pinUser('lock-shared');
      const { body } = await login(email, PIN).expect(200);
      await failTimes(email, 2);
      for (let i = 0; i < 2; i++) await http.post('/auth/unlock').send({ refreshToken: body.refreshToken, pin: '000001' }).expect(401);
      await http.post('/auth/pin').set(bearer(body.accessToken)).send({ currentCredential: '000001', newPin: NEW_PIN }).expect(401);
      const res = await http.post('/auth/unlock').send({ refreshToken: body.refreshToken, pin: PIN }).expect(429);
      expect(res.body.code).toBe('TOO_MANY_ATTEMPTS');
    });

    it('email inconnu : réponse générique, aucune erreur', async () => {
      const res = await login(uniqueEmail('inconnu'), PIN).expect(401);
      expect(res.body.message).toBe('Identifiants invalides');
    });
  });

  describe('expiration de session (refresh token : 30 jours glissants)', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    /** Vieillit la session d'un refresh token (base de test uniquement) — même empreinte que TokenService. */
    async function ageSession(refreshToken: string, days: number) {
      const refreshTokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
      const { count } = await prisma.session.updateMany({ where: { refreshTokenHash }, data: { createdAt: new Date(Date.now() - days * DAY_MS) } });
      expect(count).toBe(1);
    }

    it('session de plus de 30 jours : refresh et déverrouillage refusés (SESSION_INVALID), reconnexion par code possible', async () => {
      const { email } = await pinUser('expired');
      const { body } = await login(email, PIN).expect(200);
      await ageSession(body.refreshToken, 31);

      expect((await http.post('/auth/refresh').send({ refreshToken: body.refreshToken }).expect(401)).body.code).toBe('SESSION_INVALID');
      expect((await http.post('/auth/unlock').send({ refreshToken: body.refreshToken, pin: PIN }).expect(401)).body.code).toBe('SESSION_INVALID');
      const relogged = await login(email, PIN).expect(200);
      await http.get('/me').set(bearer(relogged.body.accessToken)).expect(200);
    });

    it('glissant : renouvelée au 29e jour, la nouvelle session repart de zéro et reste valable au-delà des 30 jours initiaux', async () => {
      const { email } = await pinUser('sliding');
      const { body } = await login(email, PIN).expect(200);
      await ageSession(body.refreshToken, 29);
      const renewed = await http.post('/auth/refresh').send({ refreshToken: body.refreshToken }).expect(200);
      expect(renewed.body.refreshToken).not.toBe(body.refreshToken);

      // 3 jours plus tard : 32 jours après la première connexion, 3 jours après le renouvellement.
      await ageSession(renewed.body.refreshToken, 3);
      const again = await http.post('/auth/refresh').send({ refreshToken: renewed.body.refreshToken }).expect(200);
      await http.get('/me').set(bearer(again.body.accessToken)).expect(200);
      // L'ancien refresh token, lui, ne sert plus jamais (rotation).
      expect((await http.post('/auth/refresh').send({ refreshToken: body.refreshToken }).expect(401)).body.code).toBe('SESSION_INVALID');
    });

    it('déverrouillage par code : renouvelle aussi la session (glissant)', async () => {
      const { email } = await pinUser('unlock-sliding');
      const { body } = await login(email, PIN).expect(200);
      await ageSession(body.refreshToken, 29);
      const unlocked = await http.post('/auth/unlock').send({ refreshToken: body.refreshToken, pin: PIN }).expect(200);
      await ageSession(unlocked.body.refreshToken, 3);
      await http.post('/auth/refresh').send({ refreshToken: unlocked.body.refreshToken }).expect(200);
    });

    it('session révoquée (changement de code sur un autre appareil, déconnexion) : refresh refusé avec SESSION_INVALID', async () => {
      const { email } = await pinUser('revoked');
      const phoneA = (await login(email, PIN).expect(200)).body;
      const phoneB = (await login(email, PIN).expect(200)).body;

      await http.post('/auth/pin').set(bearer(phoneA.accessToken)).send({ currentCredential: PIN, newPin: NEW_PIN }).expect(200);
      expect((await http.post('/auth/refresh').send({ refreshToken: phoneB.refreshToken }).expect(401)).body.code).toBe('SESSION_INVALID');
      expect((await http.post('/auth/refresh').send({ refreshToken: phoneA.refreshToken }).expect(401)).body.code).toBe('SESSION_INVALID');

      const phoneC = (await login(email, NEW_PIN).expect(200)).body;
      await http.post('/auth/logout').send({ refreshToken: phoneC.refreshToken }).expect(204);
      expect((await http.post('/auth/refresh').send({ refreshToken: phoneC.refreshToken }).expect(401)).body.code).toBe('SESSION_INVALID');
    });

    it('session révoquée par « Code oublié ? » : refresh refusé avec SESSION_INVALID', async () => {
      const { email } = await pinUser('revoked-reset');
      const { body } = await login(email, PIN).expect(200);
      await http.post('/auth/pin-reset/request').send({ email }).expect(200);
      const verified = await http.post('/auth/pin-reset/verify').send({ email, code: mailer.lastCodeFor(email) }).expect(200);
      await http.post('/auth/pin-reset/complete').send({ resetToken: verified.body.resetToken, newPin: NEW_PIN }).expect(200);
      expect((await http.post('/auth/refresh').send({ refreshToken: body.refreshToken }).expect(401)).body.code).toBe('SESSION_INVALID');
    });
  });

  describe('« Code oublié ? »', () => {
    async function resetFlow(email: string) {
      await http.post('/auth/pin-reset/request').send({ email }).expect(200);
      expect(mailer.sentPurposes.get(email)).toBe('PIN_RESET');
      const verified = await http.post('/auth/pin-reset/verify').send({ email, code: mailer.lastCodeFor(email) }).expect(200);
      return verified.body.resetToken as string;
    }

    it('parcours complet : code email -> nouveau code -> toutes les sessions révoquées, jeton à usage unique', async () => {
      const { email } = await pinUser('reset');
      const old = await login(email, PIN).expect(200);
      const resetToken = await resetFlow(email);

      await http.post('/auth/pin-reset/complete').send({ resetToken, newPin: '111111' }).expect(400);
      const done = await http.post('/auth/pin-reset/complete').send({ resetToken, newPin: NEW_PIN }).expect(200);
      expect(done.body.mustSetPin).toBe(false);
      await http.get('/me').set(bearer(done.body.accessToken)).expect(200);

      await http.post('/auth/refresh').send({ refreshToken: old.body.refreshToken }).expect(401);
      await http.post('/auth/pin-reset/complete').send({ resetToken, newPin: '730519' }).expect(400);
      await login(email, PIN).expect(401);
      await login(email, NEW_PIN).expect(200);
    });

    it('email inconnu ou non confirmé : même réponse, aucun email envoyé', async () => {
      const unknown = uniqueEmail('reset-inconnu');
      expect((await http.post('/auth/pin-reset/request').send({ email: unknown }).expect(200)).body).toEqual({ sent: true });
      expect(mailer.sentCodes.has(unknown)).toBe(false);

      const pending = uniqueEmail('reset-non-confirme');
      await http.post('/auth/signup').send({ email: pending, password: PIN, firstName: 'X', lastName: 'Y' }).expect(201);
      const verificationCode = mailer.lastCodeFor(pending);
      await http.post('/auth/pin-reset/request').send({ email: pending }).expect(200);
      expect(mailer.lastCodeFor(pending)).toBe(verificationCode);
      expect(mailer.sentPurposes.get(pending)).toBe('EMAIL_VERIFICATION');
    });

    it('un code de confirmation d’inscription ne réinitialise jamais le code personnel (usage séparé)', async () => {
      const { email } = await pinUser('reset-usage');
      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      await prisma.emailOtp.create({
        data: { userId: user.id, purpose: 'EMAIL_VERIFICATION', codeHash: await bcrypt.hash('246810', 10), expiresAt: new Date(Date.now() + 600_000) },
      });
      await http.post('/auth/pin-reset/verify').send({ email, code: '246810' }).expect(400);
    });

    it('5 mauvais codes email -> demande à refaire ; délai de 10 min pour définir le code', async () => {
      const { email } = await pinUser('reset-limit');
      await http.post('/auth/pin-reset/request').send({ email }).expect(200);
      const good = mailer.lastCodeFor(email);
      const wrong = good === '000000' ? '000001' : '000000';
      for (let i = 0; i < 5; i++) await http.post('/auth/pin-reset/verify').send({ email, code: wrong }).expect(400);
      const res = await http.post('/auth/pin-reset/verify').send({ email, code: good }).expect(400);
      expect(res.body.message).toMatch(/Trop de tentatives/);

      const resetToken = await resetFlow(email);
      await prisma.emailOtp.updateMany({ where: { user: { email }, purpose: 'PIN_RESET', consumedAt: null }, data: { verifiedAt: new Date(Date.now() - 11 * 60_000) } });
      await http.post('/auth/pin-reset/complete').send({ resetToken, newPin: NEW_PIN }).expect(400);
    });

    it('lève un blocage en cours et sert aussi de transition pour un ancien mot de passe', async () => {
      const { email } = await legacyUser('reset-legacy');
      for (let i = 0; i < 5; i++) await login(email, '000001').expect(401);
      await login(email, LEGACY_PASSWORD).expect(429);
      const resetToken = await resetFlow(email);
      await http.post('/auth/pin-reset/complete').send({ resetToken, newPin: NEW_PIN }).expect(200);
      const res = await login(email, NEW_PIN).expect(200);
      expect(res.body.mustSetPin).toBe(false);
    });

    it('nouveau code à 4 chiffres accepté ; 5 chiffres et code trivial refusés', async () => {
      const { email } = await pinUser('reset-4');
      const resetToken = await resetFlow(email);
      await http.post('/auth/pin-reset/complete').send({ resetToken, newPin: '73051' }).expect(400);
      await http.post('/auth/pin-reset/complete').send({ resetToken, newPin: '4321' }).expect(400);
      await http.post('/auth/pin-reset/complete').send({ resetToken, newPin: SHORT_PIN }).expect(200);
      await login(email, SHORT_PIN).expect(200);
    });
  });

  describe('inscription', () => {
    it('crée directement un code de 4 ou 6 chiffres (5 ou 8 caractères, code trivial refusés)', async () => {
      const email = uniqueEmail('signup');
      await http.post('/auth/signup').send({ email, password: '12345678', firstName: 'N', lastName: 'U' }).expect(400);
      await http.post('/auth/signup').send({ email, password: '73051', firstName: 'N', lastName: 'U' }).expect(400);
      await http.post('/auth/signup').send({ email, password: '123456', firstName: 'N', lastName: 'U' }).expect(400);
      await http.post('/auth/signup').send({ email, password: PIN, firstName: 'N', lastName: 'U' }).expect(201);
      const verified = await http.post('/auth/verify-email-otp').send({ email, code: mailer.lastCodeFor(email) }).expect(200);
      expect(verified.body).toEqual(expect.objectContaining({ mustSetPin: false, user: expect.objectContaining({ firstName: 'N' }) }));
      expect((await prisma.user.findUniqueOrThrow({ where: { email } })).pinSetAt).not.toBeNull();
    });

    it('code à 4 chiffres accepté ; 1234 refusé (trop simple)', async () => {
      const email = uniqueEmail('signup-4');
      await http.post('/auth/signup').send({ email, password: '1234', firstName: 'N', lastName: 'U' }).expect(400);
      await http.post('/auth/signup').send({ email, password: SHORT_PIN, firstName: 'N', lastName: 'U' }).expect(201);
      await http.post('/auth/verify-email-otp').send({ email, code: mailer.lastCodeFor(email) }).expect(200);
      await login(email, SHORT_PIN).expect(200);
    });

    it('un code de réinitialisation ne confirme jamais une adresse email', async () => {
      const email = uniqueEmail('signup-usage');
      await http.post('/auth/signup').send({ email, password: PIN, firstName: 'N', lastName: 'U' }).expect(201);
      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      await prisma.emailOtp.updateMany({ where: { userId: user.id }, data: { consumedAt: new Date() } });
      await prisma.emailOtp.create({
        data: { userId: user.id, purpose: 'PIN_RESET', codeHash: await bcrypt.hash('246810', 10), expiresAt: new Date(Date.now() + 600_000) },
      });
      await http.post('/auth/verify-email-otp').send({ email, code: '246810' }).expect(400);
    });
  });

  it('aucun code ni mot de passe dans les journaux', async () => {
    const lines: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      }),
    );
    try {
      const { email } = await legacyUser('logs');
      await login(email, '13572468').expect(401);
      const { body } = await login(email, LEGACY_PASSWORD).expect(200);
      await http.post('/auth/pin').set(bearer(body.accessToken)).send({ currentCredential: LEGACY_PASSWORD, newPin: NEW_PIN }).expect(200);
      await http.post('/auth/unlock').send({ refreshToken: 'x', pin: NEW_PIN }).expect(401);
      const relog = await login(email, NEW_PIN).expect(200);
      await http.post('/auth/pin/verify').set(bearer(relog.body.accessToken)).send({ pin: '24681357' }).expect(401);
      await http.post('/auth/pin').set(bearer(relog.body.accessToken)).send({ currentCredential: NEW_PIN, newPin: SHORT_PIN_2 }).expect(200);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    const all = lines.join('\n');
    for (const secret of ['13572468', LEGACY_PASSWORD, NEW_PIN, '24681357', SHORT_PIN_2]) expect(all).not.toContain(secret);
  });
});
