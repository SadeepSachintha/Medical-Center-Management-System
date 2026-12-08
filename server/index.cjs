const express = require('express');
const cors = require('cors');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const db = require('./database.cjs');
const mailService = require('./mailService.cjs');
const security = require('./security.cjs');
const validation = require('./validation.cjs');

// Migrate any plaintext passwords at startup
security.migratePlaintextPasswords(db);
if (security.IS_PROD) {
  security.warnDefaultCredentials(db);
}

// Helper to check doctor availability
function checkDoctorAvailability(doctor, date) {
  if (!doctor.roster) {
    return { status: true };
  }

  // 1. Check overrides (vacation / leaves)
  const dateString = date.toISOString().split('T')[0];
  if (doctor.overrides && Array.isArray(doctor.overrides)) {
    const override = doctor.overrides.find(o => o.date === dateString);
    if (override) {
      return { status: false, reason: `On leave: ${override.reason || 'Time-off'}` };
    }
  }

  // 2. Check weekly roster
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const dayName = days[date.getDay()];
  const rosterDay = doctor.roster[dayName];

  if (!rosterDay || !rosterDay.active) {
    return { status: false, reason: `Not scheduled on ${dayName}` };
  }

  // Check hours
  const currentHours = date.getHours();
  const currentMinutes = date.getMinutes();
  const currentTimeVal = currentHours * 60 + currentMinutes;

  const [startH, startM] = rosterDay.startTime.split(':').map(Number);
  const startTimeVal = startH * 60 + (startM || 0);

  const [endH, endM] = rosterDay.endTime.split(':').map(Number);
  const endTimeVal = endH * 60 + (endM || 0);

  if (currentTimeVal < startTimeVal || currentTimeVal > endTimeVal) {
    return { status: false, reason: `Outside working hours (${rosterDay.startTime} - ${rosterDay.endTime})` };
  }

  return { status: true };
}

const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY !== undefined) {
  const tp = process.env.TRUST_PROXY;
  app.set('trust proxy', tp === 'true' ? 1 : tp === 'false' ? false : tp);
}

app.use(security.securityHeaders);
app.use(
  cors((req, cb) => {
    cb(null, {
      origin: (origin, originCb) => {
        originCb(null, security.isAllowedOrigin(origin, req.headers.host));
      },
      credentials: true
    });
  })
);
app.use(express.json({ limit: '200kb' }));
app.use(security.originGuard);

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: Array.from(security.ALLOWED_ORIGINS),
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    credentials: true
  },
  allowRequest: (req, callback) => {
    callback(null, security.isAllowedOrigin(req.headers.origin, req.headers.host));
  }
});

// Helper for audit logs (server-derived actor)
function logAction(actor, action, details) {
  db.insert('audit_logs', {
    timestamp: new Date().toISOString(),
    username: actor ? actor.username : 'system',
    role: actor ? actor.role : 'system',
    action,
    details
  });
}

function logAccessDenied(req) {
  const cleanPath = req.originalUrl.split('?')[0];
  logAction(req.user, 'Access Denied', `Unauthorized ${req.method} ${cleanPath}`);
}

// Socket.io authentication & room isolation
io.use((socket, next) => {
  const cookies = security.parseCookies(socket.request.headers.cookie);
  const token = cookies[security.COOKIE_NAME];
  const user = security.authenticateToken(db, token);
  if (!user) {
    return next(new Error('unauthorized'));
  }
  socket.user = user;
  next();
});

io.on('connection', (socket) => {
  const user = socket.user;
  const allowedRooms = new Set([
    'staff',
    `role:${user.role}`,
    `user:${user.id}`,
    `session:${user.jti}`
  ]);

  for (const room of allowedRooms) {
    socket.join(room);
  }

  const msUntilExp = Math.max(0, user.exp * 1000 - Date.now());
  const expTimer = setTimeout(() => {
    socket.disconnect(true);
  }, Math.min(msUntilExp, 2147483647));

  socket.on('join_room', (room, ack) => {
    if (typeof room === 'string' && allowedRooms.has(room)) {
      socket.join(room);
      if (typeof ack === 'function') ack({ ok: true, room });
    } else {
      if (typeof ack === 'function') ack({ ok: false, error: 'forbidden' });
    }
  });

  socket.on('disconnect', () => {
    clearTimeout(expTimer);
  });
});

// Broadcast minimal non-PHI signal
function broadcastQueueUpdate() {
  io.to('staff').emit('queue-updated', { at: Date.now() });
}

const loginLimiter = security.createLoginLimiter();

// Auth Endpoints (public)
app.post('/api/auth/login', (req, res) => {
  const parsed = validation.validate(validation.loginSchema, req.body);
  if (!parsed.ok) {
    return res.status(400).json({ success: false, message: 'Username and password are required' });
  }

  const { username, password } = parsed.data;
  const ip = req.ip || 'unknown';
  const limitStatus = loginLimiter.check(ip, username);
  if (!limitStatus.allowed) {
    res.setHeader('Retry-After', String(limitStatus.retryAfterSec));
    return res.status(429).json({ success: false, message: 'Too many login attempts. Please try again later.' });
  }

  const users = db.get('users');
  const user = users.find(u => u.username === username);
  const passwordValid = security.verifyPassword(password, user ? user.password : null);

  if (user && passwordValid) {
    loginLimiter.reset(ip, username);
    const { token } = security.signSession(user);
    security.setSessionCookie(res, token);
    logAction(user, 'User Login', 'Successfully logged into MCMS');
    return res.json({ success: true, user: security.safeUser(user) });
  }

  loginLimiter.recordFailure(ip, username);
  db.insert('audit_logs', {
    timestamp: new Date().toISOString(),
    username: String(username).slice(0, 64),
    role: 'unknown',
    action: 'Failed Login',
    details: 'Invalid login attempt'
  });
  return res.status(401).json({ success: false, message: 'Invalid credentials' });
});

app.post('/api/auth/logout', (req, res) => {
  const cookies = security.parseCookies(req.headers.cookie);
  const token = cookies[security.COOKIE_NAME];
  const payload = security.verifySession(token);
  if (payload) {
    security.revokeSession(payload.jti, payload.exp);
    if (payload.jti) {
      io.in(`session:${payload.jti}`).disconnectSockets(true);
    }
  }
  security.clearSessionCookie(res);
  res.json({ success: true });
});

// Enforce authentication for all subsequent /api routes
app.use('/api', security.requireAuth(db));

app.get('/api/auth/me', (req, res) => {
  const user = db.getById('users', req.user.id);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  res.json({ user: security.safeUser(user) });
});

// Patient Endpoints
app.get('/api/patients', security.requireRole(db, 'receptionist', 'doctor', 'pharmacist'), (req, res) => {
  const rawSearch = req.query.search;
  if (typeof rawSearch !== 'string') {
    return res.status(400).json({ error: 'Search query parameter is required' });
  }
  const parsed = validation.validate(validation.searchQuerySchema, rawSearch);
  if (!parsed.ok) {
    return res.status(400).json({ error: 'Search query must be between 2 and 64 characters', details: parsed.details });
  }

  const q = parsed.data.toLowerCase();
  const matched = db.get('patients').filter(p =>
    p.id.toLowerCase() === q ||
    p.name.toLowerCase().includes(q) ||
    p.phone.includes(q) ||
    p.nationalId.toLowerCase().includes(q)
  ).slice(0, 25);

  const results = req.user.role === 'pharmacist'
    ? matched.map(({ history: _history, ...rest }) => rest)
    : matched;

  logAction(
    req.user,
    'Patient List Read',
    `Accessed ${results.length} patient record(s): ${results.map(p => p.id).join(', ') || 'none'}`
  );

  res.json(results);
});

app.post('/api/patients', security.requireRole(db, 'receptionist'), (req, res) => {
  const parsed = validation.validate(validation.patientCreateSchema, req.body);
  if (!parsed.ok) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.details });
  }

  const { name, phone, email, dob, gender, nationalId, allergies, history } = parsed.data;

  const existing = db.get('patients').find(p => p.nationalId === nationalId || p.phone === phone);
  if (existing) {
    return res.status(400).json({ error: 'Patient with this phone or National ID already exists' });
  }

  const patient = db.insert('patients', {
    name,
    phone,
    email,
    dob,
    gender,
    nationalId,
    allergies: allergies || 'None',
    history: history || 'None'
  });

  logAction(req.user, 'Patient Registration', `Registered patient ID ${patient.id}`);
  res.status(201).json(patient);
});

// Appointment & Queue Endpoints
app.get('/api/appointments', security.requireRole(db, 'receptionist', 'doctor'), (req, res) => {
  let appointments = db.get('appointments');
  if (req.user.role === 'doctor') {
    appointments = appointments.filter(a => a.doctorId === req.user.id);
  }

  const patients = db.get('patients');
  const users = db.get('users');

  const detailed = appointments.map(appt => {
    const patient = patients.find(p => p.id === appt.patientId);
    const doctor = users.find(u => u.id === appt.doctorId);
    return {
      ...appt,
      patientName: patient ? patient.name : 'Unknown Patient',
      patientPhone: patient ? patient.phone : '',
      patientAllergies: patient ? patient.allergies : '',
      doctorName: doctor ? doctor.name : 'Unknown Doctor'
    };
  });

  res.json(detailed);
});

// Minimal non-clinical Live Queue Board projection
app.get('/api/queue/board', (req, res) => {
  const appointments = db.get('appointments').filter(
    a => a.status === 'waiting' || a.status === 'in-consultation'
  );
  const patients = db.get('patients');
  const users = db.get('users');

  const board = appointments.map(appt => {
    const patient = patients.find(p => p.id === appt.patientId);
    const doctor = users.find(u => u.id === appt.doctorId);
    return {
      id: appt.id,
      tokenNumber: appt.tokenNumber,
      patientName: patient ? patient.name : 'Unknown Patient',
      doctorName: doctor ? doctor.name : 'Unknown Doctor',
      date: appt.date,
      status: appt.status,
      triageDone: Boolean(appt.triage)
    };
  });

  res.json(board);
});

app.post('/api/appointments', security.requireRole(db, 'receptionist'), (req, res) => {
  const parsed = validation.validate(validation.appointmentCreateSchema, req.body);
  if (!parsed.ok) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.details });
  }

  const { patientId, doctorId, type } = parsed.data;

  const patient = db.getById('patients', patientId);
  if (!patient) {
    return res.status(404).json({ error: 'Patient not found' });
  }

  const doctor = db.getById('users', doctorId);
  if (!doctor) {
    return res.status(404).json({ error: 'Doctor not found' });
  }
  if (doctor.role !== 'doctor') {
    return res.status(400).json({ error: 'Selected user is not a doctor' });
  }

  const checkDate = new Date();
  const availability = checkDoctorAvailability(doctor, checkDate);
  if (!availability.status) {
    return res.status(400).json({ error: `Doctor is unavailable: ${availability.reason}` });
  }

  const today = new Date().toISOString().split('T')[0];
  const todayAppts = db.get('appointments').filter(a => a.date.startsWith(today));
  const tokenNumber = String(101 + todayAppts.length);

  const appt = db.insert('appointments', {
    patientId,
    doctorId,
    tokenNumber,
    date: new Date().toISOString(),
    status: 'waiting',
    triage: null,
    type
  });

  const consultationFee = doctor.consultationFee !== undefined ? parseFloat(doctor.consultationFee) : 1500.00;

  db.insert('invoices', {
    appointmentId: appt.id,
    patientId,
    doctorId,
    date: new Date().toISOString(),
    items: [
      { name: `Doctor Consultation Fee - ${doctor.name}`, price: consultationFee, type: 'consultation' }
    ],
    total: consultationFee,
    status: 'unpaid',
    paymentMethod: ''
  });

  if (patient.email) {
    mailService.sendAppointmentConfirmation(patient, doctor, appt);
  }

  logAction(req.user, 'Token Allocation', `Assigned Token ${tokenNumber} to patient ID ${patientId} (Appointment ${appt.id})`);
  broadcastQueueUpdate();
  res.status(201).json(appt);
});

// Update Triage
app.put('/api/appointments/:id/triage', security.requireRole(db, 'receptionist', 'doctor'), (req, res) => {
  const idCheck = validation.validate(validation.idSchema, req.params.id);
  if (!idCheck.ok) {
    return res.status(400).json({ error: 'Invalid appointment ID' });
  }
  const parsed = validation.validate(validation.triageSchema, req.body);
  if (!parsed.ok) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.details });
  }

  const apptId = idCheck.data;
  const appt = db.getById('appointments', apptId);
  if (!appt) {
    return res.status(404).json({ error: 'Appointment not found' });
  }

  if (req.user.role === 'doctor' && appt.doctorId !== req.user.id) {
    logAccessDenied(req);
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (appt.status !== 'waiting' && appt.status !== 'in-consultation') {
    return res.status(409).json({ error: 'Cannot update triage for completed or cancelled appointment' });
  }

  const { bp, hr, temp, bmi } = parsed.data;
  const updated = db.update('appointments', apptId, {
    triage: { bp, hr, temp, bmi }
  });

  logAction(req.user, 'Triage Capture', `Logged vitals for appointment ${apptId}`);
  broadcastQueueUpdate();
  res.json(updated);
});

// Call Next Patient (Doctors)
app.put('/api/appointments/:id/call', security.requireRole(db, 'doctor'), (req, res) => {
  const idCheck = validation.validate(validation.idSchema, req.params.id);
  if (!idCheck.ok) {
    return res.status(400).json({ error: 'Invalid appointment ID' });
  }

  const apptId = idCheck.data;
  const appt = db.getById('appointments', apptId);
  if (!appt) {
    return res.status(404).json({ error: 'Appointment not found' });
  }

  if (appt.doctorId !== req.user.id) {
    logAccessDenied(req);
    return res.status(403).json({ error: 'Forbidden' });
  }

  const appointments = db.get('appointments');
  appointments.forEach(a => {
    if (a.doctorId === req.user.id && a.status === 'in-consultation' && a.id !== apptId) {
      db.update('appointments', a.id, { status: 'completed' });
    }
  });

  const updated = db.update('appointments', apptId, {
    status: 'in-consultation'
  });

  const patient = db.getById('patients', appt.patientId);

  logAction(req.user, 'Call Patient', `Called patient ID ${appt.patientId} (Token ${appt.tokenNumber}) to consult room`);

  io.to('staff').emit('patient-called', {
    tokenNumber: appt.tokenNumber,
    patientName: patient ? patient.name : 'Unknown',
    doctorName: req.user.name
  });

  broadcastQueueUpdate();
  res.json(updated);
});

// Complete Consultation / Checkout
app.put('/api/appointments/:id/checkout', security.requireRole(db, 'doctor'), (req, res) => {
  const idCheck = validation.validate(validation.idSchema, req.params.id);
  if (!idCheck.ok) {
    return res.status(400).json({ error: 'Invalid appointment ID' });
  }

  const apptId = idCheck.data;
  const appt = db.getById('appointments', apptId);
  if (!appt) {
    return res.status(404).json({ error: 'Appointment not found' });
  }

  if (appt.doctorId !== req.user.id) {
    logAccessDenied(req);
    return res.status(403).json({ error: 'Forbidden' });
  }

  const updated = db.update('appointments', apptId, {
    status: 'completed'
  });

  logAction(req.user, 'Consultation Complete', `Checked out appointment ${apptId}`);
  broadcastQueueUpdate();
  res.json(updated);
});

// Cancel Appointment Endpoint
app.put('/api/appointments/:id/cancel', security.requireRole(db, 'receptionist'), (req, res) => {
  const idCheck = validation.validate(validation.idSchema, req.params.id);
  if (!idCheck.ok) {
    return res.status(400).json({ error: 'Invalid appointment ID' });
  }

  const apptId = idCheck.data;
  const appt = db.getById('appointments', apptId);
  if (!appt) {
    return res.status(404).json({ error: 'Appointment not found' });
  }

  if (appt.status !== 'waiting' && appt.status !== 'in-consultation') {
    return res.status(409).json({ error: 'Only waiting or active appointments can be cancelled' });
  }

  const updated = db.update('appointments', apptId, {
    status: 'cancelled'
  });

  const invoices = db.get('invoices');
  const invoice = invoices.find(inv => inv.appointmentId === apptId);
  if (invoice && invoice.status === 'unpaid') {
    db.update('invoices', invoice.id, { status: 'void' });
  }

  const patient = db.getById('patients', appt.patientId);
  const doctor = db.getById('users', appt.doctorId);
  if (patient && patient.email) {
    mailService.sendAppointmentCancellation(patient, doctor, updated);
  }

  logAction(req.user, 'Appointment Cancelled', `Cancelled appointment ${apptId} (Token ${appt.tokenNumber})`);
  broadcastQueueUpdate();
  res.json(updated);
});

// Clinical Encounters
app.post('/api/encounters', security.requireRole(db, 'doctor'), (req, res) => {
  const parsed = validation.validate(validation.encounterCreateSchema, req.body);
  if (!parsed.ok) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.details });
  }

  const { appointmentId, notes, diagnosisCodes, prescriptions } = parsed.data;

  const appt = db.getById('appointments', appointmentId);
  if (!appt) {
    return res.status(404).json({ error: 'Appointment not found' });
  }

  if (appt.doctorId !== req.user.id) {
    logAccessDenied(req);
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (appt.status !== 'waiting' && appt.status !== 'in-consultation') {
    return res.status(409).json({ error: 'Appointment is already completed or cancelled' });
  }

  const patientId = appt.patientId;
  const doctorId = req.user.id;
  const triage = appt.triage || null;

  const encounter = db.insert('encounters', {
    appointmentId,
    patientId,
    doctorId,
    date: new Date().toISOString(),
    triage,
    notes,
    diagnosisCodes
  });

  let rx = null;
  if (prescriptions && prescriptions.length > 0) {
    rx = db.insert('prescriptions', {
      encounterId: encounter.id,
      patientId,
      doctorId,
      date: new Date().toISOString(),
      items: prescriptions,
      status: 'pending'
    });

    io.to('role:pharmacist').emit('new-prescription', { id: rx.id });
  }

  db.update('appointments', appointmentId, { status: 'completed' });

  logAction(req.user, 'Clinical Encounter Logged', `Recorded encounter ${encounter.id} for patient ID ${patientId}. Rx added: ${!!rx}`);
  broadcastQueueUpdate();
  res.status(201).json({ encounter, prescription: rx });
});

// Prescriptions List
app.get('/api/prescriptions', security.requireRole(db, 'pharmacist', 'doctor'), (req, res) => {
  let list = db.get('prescriptions');
  if (req.user.role === 'doctor') {
    list = list.filter(rx => rx.doctorId === req.user.id);
  }
  const patients = db.get('patients');

  const detailed = list.map(rx => {
    const patient = patients.find(p => p.id === rx.patientId);
    return {
      ...rx,
      patientName: patient ? patient.name : 'Unknown Patient',
      patientPhone: patient ? patient.phone : ''
    };
  });

  res.json(detailed);
});

// Dispense Prescription
app.post('/api/prescriptions/:id/dispense', security.requireRole(db, 'pharmacist'), (req, res) => {
  const idCheck = validation.validate(validation.idSchema, req.params.id);
  if (!idCheck.ok) {
    return res.status(400).json({ error: 'Invalid prescription ID' });
  }

  const rxId = idCheck.data;
  const rx = db.getById('prescriptions', rxId);
  if (!rx) {
    return res.status(404).json({ error: 'Prescription not found' });
  }

  if (rx.status !== 'pending') {
    return res.status(409).json({ error: 'Prescription already dispensed or not pending' });
  }

  const issuingDoctor = db.getById('users', rx.doctorId);
  const encounter = db.getById('encounters', rx.encounterId);
  if (!issuingDoctor || issuingDoctor.role !== 'doctor' || !encounter) {
    return res.status(409).json({ error: 'Prescription lacks valid issuing physician or encounter record' });
  }

  const inventory = db.get('inventory');
  rx.items.forEach(item => {
    const match = inventory.find(
      inv => item.drugName.toLowerCase().includes(inv.name.toLowerCase()) || inv.name.toLowerCase().includes(item.drugName.toLowerCase())
    );
    if (match) {
      const deductQty = 30;
      const newQty = Math.max(0, match.qty - deductQty);
      db.update('inventory', match.id, { qty: newQty });
    }
  });

  const updatedRx = db.update('prescriptions', rxId, { status: 'dispensed' });

  if (encounter.appointmentId) {
    const invoices = db.get('invoices');
    const invoice = invoices.find(inv => inv.appointmentId === encounter.appointmentId);

    if (invoice) {
      const pharmacyItems = rx.items.map(item => {
        const match = inventory.find(
          inv => item.drugName.toLowerCase().includes(inv.name.toLowerCase()) || inv.name.toLowerCase().includes(item.drugName.toLowerCase())
        );
        const itemPrice = match ? match.price : 400.00;
        return {
          name: `${item.drugName} (Dispensed)`,
          price: itemPrice,
          type: 'pharmacy'
        };
      });

      const updatedItems = [...invoice.items, ...pharmacyItems];
      const newTotal = updatedItems.reduce((acc, curr) => acc + curr.price, 0);

      db.update('invoices', invoice.id, {
        items: updatedItems,
        total: parseFloat(newTotal.toFixed(2))
      });
    }
  }

  logAction(req.user, 'Prescription Dispensed', `Dispensed prescription ${rxId} for patient ID ${rx.patientId}`);

  io.to('role:pharmacist').to(`user:${rx.doctorId}`).emit('prescription-dispensed', rxId);
  res.json(updatedRx);
});

// Inventory Endpoints
app.get('/api/inventory', security.requireRole(db, 'pharmacist', 'doctor', 'admin'), (req, res) => {
  res.json(db.get('inventory'));
});

app.post('/api/inventory', security.requireRole(db, 'pharmacist', 'admin'), (req, res) => {
  const parsed = validation.validate(validation.inventoryCreateSchema, req.body);
  if (!parsed.ok) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.details });
  }

  const { name, qty, price, batchNumber, expiryDate, minStockLevel } = parsed.data;

  const item = db.insert('inventory', {
    name,
    qty,
    price,
    batchNumber: batchNumber || 'GEN-' + Math.floor(Math.random() * 1000),
    expiryDate: expiryDate || '2028-12-31',
    minStockLevel: minStockLevel !== undefined ? minStockLevel : 10
  });

  logAction(req.user, 'Inventory Add', `Added inventory item ${item.id} (Qty: ${qty})`);
  res.status(201).json(item);
});

// OTC Direct Sales
app.post('/api/inventory/otc', security.requireRole(db, 'pharmacist'), (req, res) => {
  const parsed = validation.validate(validation.otcSaleSchema, req.body);
  if (!parsed.ok) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.details });
  }

  const { items, paymentMethod } = parsed.data;

  // Verify all items exist before mutating stock
  const resolved = [];
  for (const saleItem of items) {
    const invItem = db.getById('inventory', saleItem.id);
    if (!invItem) {
      return res.status(404).json({ error: `Inventory item ${saleItem.id} not found` });
    }
    resolved.push({ invItem, saleQty: saleItem.qty });
  }

  const invoiceItems = [];
  let total = 0;

  for (const { invItem, saleQty } of resolved) {
    const newQty = Math.max(0, invItem.qty - saleQty);
    db.update('inventory', invItem.id, { qty: newQty });

    const itemTotal = invItem.price * saleQty;
    invoiceItems.push({
      name: `${invItem.name} x${saleQty} (OTC)`,
      price: parseFloat(itemTotal.toFixed(2)),
      type: 'pharmacy'
    });
    total += itemTotal;
  }

  const invoice = db.insert('invoices', {
    appointmentId: null,
    patientId: null,
    doctorId: null,
    date: new Date().toISOString(),
    items: invoiceItems,
    total: parseFloat(total.toFixed(2)),
    status: 'paid',
    paymentMethod
  });

  logAction(req.user, 'OTC Sale', `Processed OTC invoice ${invoice.id}, Total: LKR ${total.toFixed(2)}`);
  res.status(201).json(invoice);
});

// Invoice Endpoints
app.get('/api/invoices', security.requireRole(db, 'receptionist', 'admin'), (req, res) => {
  const invoices = db.get('invoices');
  const patients = db.get('patients');

  const detailed = invoices.map(inv => {
    const patient = patients.find(p => p.id === inv.patientId);
    return {
      ...inv,
      patientName: patient ? patient.name : 'Walk-in / Counter OTC',
      patientPhone: patient ? patient.phone : ''
    };
  });
  res.json(detailed);
});

app.post('/api/invoices/:id/pay', security.requireRole(db, 'receptionist'), (req, res) => {
  const idCheck = validation.validate(validation.idSchema, req.params.id);
  if (!idCheck.ok) {
    return res.status(400).json({ error: 'Invalid invoice ID' });
  }
  const parsed = validation.validate(validation.payInvoiceSchema, req.body);
  if (!parsed.ok) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.details });
  }

  const invId = idCheck.data;
  const { paymentMethod } = parsed.data;

  const invoice = db.getById('invoices', invId);
  if (!invoice) {
    return res.status(404).json({ error: 'Invoice not found' });
  }
  if (invoice.status !== 'unpaid') {
    return res.status(409).json({ error: 'Invoice is already paid or void' });
  }

  const updated = db.update('invoices', invId, {
    status: 'paid',
    paymentMethod
  });

  if (updated.patientId) {
    const patient = db.getById('patients', updated.patientId);
    if (patient && patient.email) {
      (async () => {
        try {
          const doctor = updated.doctorId ? db.getById('users', updated.doctorId) : null;
          const appointment = updated.appointmentId ? db.getById('appointments', updated.appointmentId) : null;

          let encounter = null;
          let prescription = null;

          if (updated.appointmentId) {
            const encounters = db.get('encounters');
            encounter = encounters.find(e => e.appointmentId === updated.appointmentId);
            if (encounter) {
              const prescriptions = db.get('prescriptions');
              prescription = prescriptions.find(p => p.encounterId === encounter.id);
            }
          }

          if (!encounter) {
            encounter = {
              date: updated.date,
              notes: "Routine patient visit completed. Paid receipt issued.",
              diagnosisCodes: "Z00.0 (General Medical Examination)"
            };
          }

          await mailService.sendCheckoutReceiptAndSummary(patient, doctor, appointment, updated, encounter, prescription);
        } catch (err) {
          console.error('Asynchronous receipt/summary emailing error:', err && err.code ? err.code : 'unknown error');
        }
      })();
    }
  }

  logAction(req.user, 'Invoice Checkout', `Processed payment for invoice ${invId} via ${paymentMethod}`);
  res.json(updated);
});

// Audit Logs Endpoints
app.get('/api/audit-logs', security.requireRole(db, 'admin'), (req, res) => {
  res.json(db.get('audit_logs'));
});

// Dashboard Analytics Endpoint
app.get('/api/dashboard/stats', (req, res) => {
  const today = new Date().toISOString().split('T')[0];
  const appointments = db.get('appointments');
  const invoices = db.get('invoices');
  const inventory = db.get('inventory');

  const todayAppts = appointments.filter(a => a.date.startsWith(today));
  const waitingCount = todayAppts.filter(a => a.status === 'waiting').length;
  const consultingCount = todayAppts.filter(a => a.status === 'in-consultation').length;
  const completedCount = todayAppts.filter(a => a.status === 'completed').length;

  let finance = null;
  if (req.user.role === 'admin' || req.user.role === 'receptionist') {
    const totalRevenue = invoices
      .filter(inv => inv.status === 'paid')
      .reduce((acc, curr) => acc + curr.total, 0);

    const revenueToday = invoices
      .filter(inv => inv.status === 'paid' && inv.date.startsWith(today))
      .reduce((acc, curr) => acc + curr.total, 0);

    finance = {
      totalRevenue: parseFloat(totalRevenue.toFixed(2)),
      revenueToday: parseFloat(revenueToday.toFixed(2))
    };
  }

  const lowStockCount = inventory.filter(inv => inv.qty <= inv.minStockLevel).length;

  const todayMs = new Date().getTime();
  const next30DaysMs = todayMs + (30 * 24 * 60 * 60 * 1000);
  const expiringSoonCount = inventory.filter(inv => {
    const expMs = new Date(inv.expiryDate).getTime();
    return expMs > todayMs && expMs <= next30DaysMs;
  }).length;

  res.json({
    queue: {
      todayTotal: todayAppts.length,
      waiting: waitingCount,
      consulting: consultingCount,
      completed: completedCount
    },
    finance,
    inventory: {
      lowStock: lowStockCount,
      expiringSoon: expiringSoonCount
    }
  });
});

// Admin User Management
app.post('/api/admin/users', security.requireRole(db, 'admin'), (req, res) => {
  const parsed = validation.validate(validation.userCreateSchema, req.body);
  if (!parsed.ok) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.details });
  }

  const { name, username, password, role, specialty } = parsed.data;

  const existing = db.get('users').find(u => u.username === username);
  if (existing) {
    return res.status(400).json({ error: 'Username already taken' });
  }

  const user = db.insert('users', {
    name,
    username,
    password: security.hashPassword(password),
    role,
    specialty: specialty || 'Medical Staff',
    tokenVersion: 0
  });

  logAction(req.user, 'User Account Creation', `Created user account ${user.id} (Role: ${role})`);
  res.status(201).json(security.safeUser(user));
});

app.get('/api/admin/users', security.requireRole(db, 'admin'), (req, res) => {
  const users = db.get('users');
  res.json(users.map(u => security.safeUser(u)));
});

app.get('/api/admin/backup', security.requireRole(db, 'admin'), (req, res) => {
  const sanitizedUsers = (db.data.users || []).map(u => security.safeUser(u));
  logAction(req.user, 'Database Backup Export', 'Exported sanitized database backup');
  res.json({
    ...db.data,
    users: sanitizedUsers
  });
});

app.put('/api/admin/users/:id', security.requireRole(db, 'admin'), (req, res) => {
  const idCheck = validation.validate(validation.idSchema, req.params.id);
  if (!idCheck.ok) {
    return res.status(400).json({ error: 'Invalid user ID' });
  }
  const parsed = validation.validate(validation.userUpdateSchema, req.body);
  if (!parsed.ok) {
    return res.status(400).json({ error: 'Validation failed', details: parsed.details });
  }

  const id = idCheck.data;
  const user = db.getById('users', id);
  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }

  const updates = { ...parsed.data };
  if (updates.username && updates.username !== user.username) {
    const taken = db.get('users').find(u => u.username === updates.username && u.id !== id);
    if (taken) {
      return res.status(400).json({ error: 'Username already taken' });
    }
  }

  const credsChanged =
    Boolean(updates.password) ||
    (updates.role !== undefined && updates.role !== user.role);

  if (updates.password) {
    updates.password = security.hashPassword(updates.password);
  }
  if (credsChanged) {
    updates.tokenVersion = (user.tokenVersion || 0) + 1;
  }

  const updatedUser = db.update('users', id, updates);
  if (credsChanged) {
    io.in(`user:${id}`).disconnectSockets(true);
  }

  logAction(req.user, 'User Account Update', `Updated user account ${id}`);
  res.json(security.safeUser(updatedUser));
});

// API 404 handler
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Production Static Client Serve
if (process.env.NODE_ENV === 'production') {
  app.use(express.static(path.join(__dirname, '../dist')));
  app.get(/^(?!\/api\/|\/socket\.io\/).*/, (req, res) => {
    res.sendFile(path.join(__dirname, '../dist/index.html'));
  });
}

// Central Error Handler
app.use((err, req, res, _next) => {
  if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400))) {
    return res.status(400).json({ error: 'Malformed JSON body' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Payload too large' });
  }

  console.error(`${req.method} ${req.path} ${err?.name || 'Error'} ${err?.code || ''}`.trim());
  if (!security.IS_PROD && process.env.NODE_ENV !== 'test' && err?.stack) {
    console.error(err.stack);
  }
  res.status(500).json({ error: 'Internal server error' });
});

const PORT = process.env.PORT || 3001;
if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`MCMS Express & WebSockets server running on port ${PORT}`);
  });
}

module.exports = { app, server, io };
