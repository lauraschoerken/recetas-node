import request from 'supertest';
import { createApp } from '../app';
import { createTestUser, cleanupTestUser, TestUser } from './helpers';

const app = createApp();

describe('Auth Controller', () => {
  let testUser: TestUser;

  afterEach(async () => {
    if (testUser) {
      await cleanupTestUser(testUser.id);
    }
  });

  describe('POST /api/admin/users', () => {
    let admin: TestUser;
    const create = (token: string | null, body: object) => {
      const req = request(app).post('/api/admin/users').send(body);
      return token ? req.set('Authorization', `Bearer ${token}`) : req;
    };

    beforeEach(async () => {
      admin = await createTestUser('jefa', 'ADMIN');
    });

    afterEach(async () => {
      await cleanupTestUser(admin.id);
    });

    it('no hay registro público', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({ email: 'fuera@test.com', password: '1', name: 'Fuera' });

      expect(res.status).toBe(404);
    });

    it('solo un administrador crea cuentas, y la persona entra con ella', async () => {
      const email = `nueva${Date.now()}@test.com`;
      const body = { email, password: '1', name: 'Nueva' };
      testUser = await createTestUser('normal');
      expect((await create(null, body)).status).toBe(401);
      expect((await create(testUser.token, body)).status).toBe(403);
      await cleanupTestUser(testUser.id);

      const res = await create(admin.token, body);
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ email, name: 'Nueva', role: 'USER' });
      expect(res.body).not.toHaveProperty('password');
      testUser = { ...res.body, token: '' };

      const login = await request(app)
        .post('/api/auth/login')
        .send({ identifier: email, password: '1' });
      expect(login.status).toBe(200);
    });

    it('rechaza datos incompletos y correos repetidos en mayúsculas', async () => {
      testUser = await createTestUser('repetida');

      expect((await create(admin.token, { email: 'incompleta@test.com' })).status).toBe(400);
      expect(
        (await create(admin.token, { email: testUser.email.toUpperCase(), password: '1', name: 'X' })).status,
      ).toBe(400);
    });
  });

  describe('POST /api/auth/login', () => {
    beforeEach(async () => {
      testUser = await createTestUser('login');
    });

    it('should login with valid credentials', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({
          email: testUser.email,
          password: 'password123'
        });

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('token');
      expect(res.body).toHaveProperty('user');
    });

    it('should return 401 with invalid password', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({
          email: testUser.email,
          password: 'wrongpassword'
        });

      expect(res.status).toBe(401);
    });

    it('should return 401 with non-existent email', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({
          email: 'nonexistent@test.com',
          password: 'password123'
        });

      expect(res.status).toBe(401);
    });
  });

  describe('GET /api/auth/me', () => {
    beforeEach(async () => {
      testUser = await createTestUser('me');
    });

    it('should return current user with valid token', async () => {
      const res = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${testUser.token}`);

      expect(res.status).toBe(200);
      expect(res.body.id).toBe(testUser.id);
      expect(res.body.email).toBe(testUser.email);
    });

    it('should return 401 without token', async () => {
      const res = await request(app)
        .get('/api/auth/me');

      expect(res.status).toBe(401);
    });

    it('should return 401 with invalid token', async () => {
      const res = await request(app)
        .get('/api/auth/me')
        .set('Authorization', 'Bearer invalid-token');

      expect(res.status).toBe(401);
    });
  });
});
