const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmpDbFile = path.join(os.tmpdir(), `mcms-sec-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-key-with-at-least-48-characters-123456';
process.env.MCMS_DB_FILE = tmpDbFile;
process.env.MAIL_TRANSPORT = 'disabled';

const { server, io } = require('../index.cjs');
const { escapeHtml } = require('../mailService.cjs');
const { io: ioClient } = require('socket.io-client');

let baseUrl = '';

async function loginAs(username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  const cookies = res.headers.getSetCookie();
  const cookieHeader = cookies.map(c => c.split(';')[0]).join('; ');
  const body = await res.json();
  return { res, body, cookies, cookieHeader };
}

function connectSocket(cookieHeader) {
  const opts = {
    transports: ['websocket'],
    reconnection: false
  };
  if (cookieHeader) {
    opts.extraHeaders = { Cookie: cookieHeader };
  }
  return ioClient(baseUrl, opts);
}

describe('Aura MCMS Security Hardening Suite', () => {
  before(async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => {
      io.close(() => {
        server.close(() => resolve());
      });
    });
    for (const f of [tmpDbFile, `${tmpDbFile}.tmp`]) {
      if (fs.existsSync(f)) {
        fs.unlinkSync(f);
      }
    }
  });

  it('1. Rejects unauthenticated REST requests and unauthenticated Socket.io handshakes', async () => {
    const r1 = await fetch(`${baseUrl}/api/patients?search=jo`);
    assert.equal(r1.status, 401);

    const r2 = await fetch(`${baseUrl}/api/audit-logs`);
    assert.equal(r2.status, 401);

    const r3 = await fetch(`${baseUrl}/api/admin/backup`);
    assert.equal(r3.status, 401);

    const sockErr = await new Promise((resolve) => {
      const s = connectSocket(null);
      s.on('connect', () => {
        s.close();
        resolve(new Error('unexpectedly connected'));
      });
      s.on('connect_error', (err) => {
        s.close();
        resolve(err);
      });
    });
    assert.equal(sockErr.message, 'unauthorized');
  });

  it('2. Enforces password verification, login rate limiting, and hardened HttpOnly SameSite=Strict session cookies', async () => {
    const bad = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ratelimit_probe_user', password: 'wrong' })
    });
    assert.equal(bad.status, 401);

    for (let i = 0; i < 4; i++) {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'ratelimit_probe_user', password: 'wrong' })
      });
      assert.equal(r.status, 401);
    }

    const sixth = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ratelimit_probe_user', password: 'wrong' })
    });
    assert.equal(sixth.status, 429);

    const ok = await loginAs('receptionist', 'reception123');
    assert.equal(ok.res.status, 200);
    assert.equal(ok.body.success, true);
    assert.equal('password' in ok.body.user, false);
    const setCookie = ok.cookies.join('; ');
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
  });

  it('3. Enforces Receptionist RBAC boundaries and patient search validation', async () => {
    const { cookieHeader } = await loginAs('receptionist', 'reception123');

    const rxRes = await fetch(`${baseUrl}/api/prescriptions`, { headers: { Cookie: cookieHeader } });
    assert.equal(rxRes.status, 403);

    const encRes = await fetch(`${baseUrl}/api/encounters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ appointmentId: 'a-2', notes: 'test', diagnosisCodes: 'A00', prescriptions: [] })
    });
    assert.equal(encRes.status, 403);

    const auditRes = await fetch(`${baseUrl}/api/audit-logs`, { headers: { Cookie: cookieHeader } });
    assert.equal(auditRes.status, 403);

    const patOk = await fetch(`${baseUrl}/api/patients?search=jo`, { headers: { Cookie: cookieHeader } });
    assert.equal(patOk.status, 200);
    const patData = await patOk.json();
    assert.ok(Array.isArray(patData));

    const patEmpty = await fetch(`${baseUrl}/api/patients`, { headers: { Cookie: cookieHeader } });
    assert.equal(patEmpty.status, 400);
  });

  it('4. Enforces Pharmacist RBAC boundaries and omits medical history on patient lookup', async () => {
    const { cookieHeader } = await loginAs('pharmacist', 'pharmacy123');

    const triageRes = await fetch(`${baseUrl}/api/appointments/a-2/triage`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ bp: '120/80', hr: '72', temp: '98.6', bmi: '22.0' })
    });
    assert.equal(triageRes.status, 403);

    const encRes = await fetch(`${baseUrl}/api/encounters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ appointmentId: 'a-2', notes: 'test', diagnosisCodes: 'A00', prescriptions: [] })
    });
    assert.equal(encRes.status, 403);

    const apptRes = await fetch(`${baseUrl}/api/appointments`, { headers: { Cookie: cookieHeader } });
    assert.equal(apptRes.status, 403);

    const rxRes = await fetch(`${baseUrl}/api/prescriptions`, { headers: { Cookie: cookieHeader } });
    assert.equal(rxRes.status, 200);

    const patRes = await fetch(`${baseUrl}/api/patients?search=jo`, { headers: { Cookie: cookieHeader } });
    assert.equal(patRes.status, 200);
    const pats = await patRes.json();
    assert.ok(pats.length > 0);
    assert.equal('history' in pats[0], false);
  });

  it('5. Enforces Doctor ownership isolation (prevents cross-doctor IDOR)', async () => {
    const admin = await loginAs('admin', 'admin123');
    const createDoc2 = await fetch(`${baseUrl}/api/admin/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookieHeader },
      body: JSON.stringify({
        name: 'Dr. Second',
        username: 'doctor2',
        password: 'StrongPassword123!',
        role: 'doctor',
        specialty: 'Cardiology'
      })
    });
    assert.equal(createDoc2.status, 201);
    const doc2User = await createDoc2.json();
    assert.equal('password' in doc2User, false);

    const doc2 = await loginAs('doctor2', 'StrongPassword123!');
    const doc2ApptsRes = await fetch(`${baseUrl}/api/appointments`, { headers: { Cookie: doc2.cookieHeader } });
    assert.equal(doc2ApptsRes.status, 200);
    const doc2Appts = await doc2ApptsRes.json();
    assert.equal(doc2Appts.some(a => a.doctorId === 'u-2'), false);

    const callIdor = await fetch(`${baseUrl}/api/appointments/a-2/call`, {
      method: 'PUT',
      headers: { Cookie: doc2.cookieHeader }
    });
    assert.equal(callIdor.status, 403);

    const encIdor = await fetch(`${baseUrl}/api/encounters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: doc2.cookieHeader },
      body: JSON.stringify({ appointmentId: 'a-2', notes: 'IDOR attempt', diagnosisCodes: 'Z00', prescriptions: [] })
    });
    assert.equal(encIdor.status, 403);

    const doc1 = await loginAs('doctor', 'doctor123');
    const encOk = await fetch(`${baseUrl}/api/encounters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: doc1.cookieHeader },
      body: JSON.stringify({ appointmentId: 'a-2', notes: 'Legitimate consult', diagnosisCodes: 'J00', prescriptions: [] })
    });
    assert.equal(encOk.status, 201);
  });

  it('6. Redacts passwords from Admin endpoints/backups and hashes stored passwords with scrypt', async () => {
    const admin = await loginAs('admin', 'admin123');

    const usersRes = await fetch(`${baseUrl}/api/admin/users`, { headers: { Cookie: admin.cookieHeader } });
    assert.equal(usersRes.status, 200);
    const users = await usersRes.json();
    assert.ok(users.every(u => !('password' in u)));

    const backupRes = await fetch(`${baseUrl}/api/admin/backup`, { headers: { Cookie: admin.cookieHeader } });
    assert.equal(backupRes.status, 200);
    const backup = await backupRes.json();
    assert.ok(backup.users.every(u => !('password' in u)));

    const createRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookieHeader },
      body: JSON.stringify({
        name: 'Nurse Check',
        username: 'nursecheck',
        password: 'AnotherStrongPassword1!',
        role: 'receptionist',
        specialty: 'Triage'
      })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal('password' in created, false);

    const rawDb = JSON.parse(fs.readFileSync(tmpDbFile, 'utf8'));
    const storedUser = rawDb.users.find(u => u.username === 'nursecheck');
    assert.ok(storedUser);
    assert.ok(storedUser.password.startsWith('scrypt$'));
  });

  it('7. Rejects invalid clinical/pharmacy payloads and escapes HTML in email templates', async () => {
    const recep = await loginAs('receptionist', 'reception123');
    const badTriage = await fetch(`${baseUrl}/api/appointments/a-2/triage`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: recep.cookieHeader },
      body: JSON.stringify({ bp: 'abc', hr: '72', temp: '98.6', bmi: '22.0' })
    });
    assert.equal(badTriage.status, 400);

    const pharm = await loginAs('pharmacist', 'pharmacy123');
    const badOtc = await fetch(`${baseUrl}/api/inventory/otc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: pharm.cookieHeader },
      body: JSON.stringify({ items: [{ id: 'i-1', qty: -5 }], paymentMethod: 'Cash' })
    });
    assert.equal(badOtc.status, 400);

    const doc = await loginAs('doctor', 'doctor123');
    const tooManyRx = Array.from({ length: 31 }, (_, idx) => ({
      drugName: `Drug ${idx}`,
      dosage: '1 tab',
      frequency: 'OD',
      duration: '5d'
    }));
    const badEnc = await fetch(`${baseUrl}/api/encounters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: doc.cookieHeader },
      body: JSON.stringify({ appointmentId: 'a-2', notes: 'test', diagnosisCodes: 'A00', prescriptions: tooManyRx })
    });
    assert.equal(badEnc.status, 400);

    const escaped = escapeHtml('<img onerror=x>');
    assert.equal(escaped.includes('<'), false);
    assert.equal(escaped, '&lt;img onerror=x&gt;');
  });

  it('8. Isolates Socket.io rooms and strips PHI from queue-updated broadcasts', async () => {
    const recep = await loginAs('receptionist', 'reception123');
    const socket = connectSocket(recep.cookieHeader);

    await new Promise((resolve, reject) => {
      socket.on('connect', resolve);
      socket.on('connect_error', reject);
    });

    const joinAck = await new Promise((resolve) => {
      socket.emit('join_room', 'role:pharmacist', (ack) => resolve(ack));
    });
    assert.equal(joinAck.ok, false);
    assert.equal(joinAck.error, 'forbidden');

    const updatePromise = new Promise((resolve) => {
      socket.once('queue-updated', (payload) => resolve(payload));
    });

    const apptRes = await fetch(`${baseUrl}/api/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: recep.cookieHeader },
      body: JSON.stringify({ patientId: 'p-1', doctorId: 'u-2', type: 'walk-in' })
    });
    assert.equal(apptRes.status, 201);

    const payload = await updatePromise;
    assert.equal('patients' in payload, false);
    assert.equal('appointments' in payload, false);
    assert.equal(typeof payload.at, 'number');

    socket.close();
  });

  it('9. Blocks cross-origin mutating API requests via Origin guard', async () => {
    const recep = await loginAs('receptionist', 'reception123');
    const parsedUrl = new URL(baseUrl);

    const status = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: parsedUrl.hostname,
          port: parsedUrl.port,
          path: '/api/patients',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://evil.example',
            Cookie: recep.cookieHeader
          }
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on('error', reject);
      req.write(JSON.stringify({ name: 'Evil', phone: '1234567', nationalId: 'NID-EVIL1' }));
      req.end();
    });

    assert.equal(status, 403);
  });

  it('10. Revokes session JWT on logout so reused cookie returns 401', async () => {
    const recep = await loginAs('receptionist', 'reception123');
    const meBefore = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: recep.cookieHeader } });
    assert.equal(meBefore.status, 200);

    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: recep.cookieHeader }
    });
    assert.equal(logoutRes.status, 200);

    const meAfter = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: recep.cookieHeader } });
    assert.equal(meAfter.status, 401);
  });
});
