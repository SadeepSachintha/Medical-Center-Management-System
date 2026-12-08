const { z } = require('zod');

function stripControlChars(val) {
  // oxlint-disable-next-line no-control-regex
  return val.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim();
}

const text = (max, min = 0) =>
  z.preprocess(
    (v) => (typeof v === 'string' ? stripControlChars(v) : v),
    min > 0 ? z.string().min(min).max(max) : z.string().max(max)
  );

const idSchema = z.string().regex(/^[a-z]{1,3}-\d{1,12}$/, 'Invalid identifier format');

function validate(schema, data) {
  const result = schema.safeParse(data);
  if (!result.success) {
    return {
      ok: false,
      details: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message
      }))
    };
  }
  return { ok: true, data: result.data };
}

const loginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256)
});

const patientCreateSchema = z.object({
  name: text(120, 2),
  phone: z.string().trim().regex(/^\+?[0-9\s-]{7,20}$/, 'Invalid phone number'),
  email: z.union([z.literal(''), z.email().max(254)]).optional().default(''),
  dob: z.union([z.literal(''), z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'DOB must be YYYY-MM-DD')]).optional().default(''),
  gender: z.enum(['Male', 'Female', 'Other']).optional().default('Male'),
  nationalId: z.string().trim().regex(/^[A-Za-z0-9-]{4,32}$/, 'Invalid National ID'),
  allergies: text(1000).optional().default('None'),
  history: text(5000).optional().default('None')
});

const appointmentCreateSchema = z.object({
  patientId: idSchema,
  doctorId: idSchema,
  type: z.enum(['walk-in', 'scheduled', 'follow-up']).optional().default('walk-in')
});

const triageSchema = z.object({
  bp: z.coerce.string().trim().regex(/^\d{2,3}\/\d{2,3}$/, 'BP must be like 120/80'),
  hr: z.coerce.string().trim().regex(/^\d{2,3}$/, 'HR must be numeric'),
  temp: z.coerce.string().trim().regex(/^\d{2,3}(\.\d{1,2})?$/, 'Temperature must be numeric'),
  bmi: z.coerce.string().trim().regex(/^\d{1,2}(\.\d{1,2})?$/, 'BMI must be numeric')
});

const prescriptionItemSchema = z.object({
  drugName: text(120, 1),
  dosage: text(60).optional().default('1 tab'),
  frequency: text(60).optional().default('Once daily'),
  duration: text(60).optional().default('30 days')
});

const encounterCreateSchema = z.object({
  appointmentId: idSchema,
  notes: text(10000).optional().default(''),
  diagnosisCodes: text(500).optional().default(''),
  prescriptions: z.array(prescriptionItemSchema).max(30).optional().default([])
});

const emptyToUndefined = (v) => (v === '' || v === null ? undefined : v);

const inventoryCreateSchema = z.object({
  name: text(120, 1),
  qty: z.coerce.number().int().min(0).max(100000),
  price: z.coerce.number().min(0).max(1e7),
  batchNumber: z.preprocess(emptyToUndefined, text(40).optional()),
  expiryDate: z.preprocess(
    emptyToUndefined,
    z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expiry date must be YYYY-MM-DD').optional()
  ),
  minStockLevel: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(100000).optional())
});

const otcSaleSchema = z.object({
  items: z
    .array(
      z.object({
        id: idSchema,
        qty: z.coerce.number().int().min(1).max(1000)
      })
    )
    .min(1)
    .max(50),
  paymentMethod: z.enum(['Cash', 'Card', 'QR Code']).optional().default('Cash')
});

const payInvoiceSchema = z.object({
  paymentMethod: z.enum(['Cash', 'Card', 'Insurance', 'QR Code']).optional().default('Cash')
});

const userCreateSchema = z.object({
  name: text(120, 2),
  username: z.string().trim().regex(/^[a-zA-Z0-9._-]{3,32}$/, 'Invalid username format'),
  password: z.string().min(8).max(128),
  role: z.enum(['admin', 'doctor', 'receptionist', 'pharmacist']),
  specialty: text(120).optional().default('Medical Staff')
});

const daysEnum = z.enum(['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']);
const timeRegex = /^([01]\d|2[0-3]):[0-5]\d$/;

const rosterSchema = z.partialRecord(
  daysEnum,
  z.object({
    active: z.boolean(),
    startTime: z.string().regex(timeRegex, 'Time must be HH:MM'),
    endTime: z.string().regex(timeRegex, 'Time must be HH:MM')
  })
);

const userUpdateSchema = z.object({
  name: text(120, 2).optional(),
  username: z.string().trim().regex(/^[a-zA-Z0-9._-]{3,32}$/, 'Invalid username format').optional(),
  password: z.preprocess(emptyToUndefined, z.string().min(8).max(128).optional()),
  role: z.enum(['admin', 'doctor', 'receptionist', 'pharmacist']).optional(),
  specialty: text(120).optional(),
  roomNumber: text(20).optional(),
  consultationFee: z.preprocess(emptyToUndefined, z.coerce.number().min(0).max(1e6).optional()),
  bio: text(2000).optional(),
  roster: rosterSchema.optional(),
  overrides: z
    .array(
      z.object({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD'),
        reason: text(200).optional().default('')
      })
    )
    .max(366)
    .optional()
});

const searchQuerySchema = z.string().transform(stripControlChars).pipe(z.string().min(2).max(64));

module.exports = {
  idSchema,
  validate,
  loginSchema,
  patientCreateSchema,
  appointmentCreateSchema,
  triageSchema,
  encounterCreateSchema,
  inventoryCreateSchema,
  otcSaleSchema,
  payInvoiceSchema,
  userCreateSchema,
  userUpdateSchema,
  searchQuerySchema
};
