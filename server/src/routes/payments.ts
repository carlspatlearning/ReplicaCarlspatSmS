import { Router } from "express";
import crypto from "crypto";
import { z } from "zod";
import { Prisma, PaymentMethod, PaymentStatus, Role } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { ApiError } from "../utils/apiError";
import { asyncHandler } from "../middleware/error";
import { validate } from "../middleware/validate";
import { authenticate, authorize, assertCanAccessStudent } from "../middleware/auth";
import { currentSchoolId, requireActiveSchool } from "../middleware/tenant";
import { audit } from "../middleware/audit";
import { nextReceiptNo } from "../utils/ids";
import { getFeeBalance } from "../services/feeService";
import { renderReceipt } from "../services/pdfService";
import { sendEmail } from "../services/notify";
import { env } from "../config/env";
import { getPagination, paginated } from "../utils/pagination";

const router = Router();

const FEE_MANAGERS: Role[] = [Role.SUPER_ADMIN, Role.ADMIN, Role.ACCOUNTANT];

/**
 * The Paystack secret to use for one school.
 *
 * Each school takes fees into its own Paystack account, so the key belongs to
 * the school rather than the server. The server-wide key remains as a fallback
 * for the founding school, which was set up before schools had their own.
 */
async function paystackSecretFor(schoolId: string): Promise<string> {
  const school = await prisma.school.findUnique({
    where: { id: schoolId },
    select: { paystackSecretKey: true },
  });
  return school?.paystackSecretKey || env.paystackSecret;
}

async function notifyParentOfPayment(paymentId: string) {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      student: { include: { parent: { include: { user: true } } } },
      term: { include: { session: true } },
      school: { select: { name: true } },
    },
  });
  const parentEmail = payment?.student.parent?.user.email;
  if (payment && parentEmail) {
    const balance = await getFeeBalance(payment.studentId, payment.termId);
    await sendEmail(
      parentEmail,
      `Fee payment receipt — ${payment.receiptNo}`,
      `<p>Dear Parent,</p>
       <p>We received <b>NGN ${Number(payment.amount).toLocaleString()}</b> for
       ${payment.student.firstName} ${payment.student.lastName} (${payment.student.admissionNo})
       — ${payment.term.name}, ${payment.term.session.name}.</p>
       <p>Outstanding balance: <b>NGN ${balance.outstanding.toLocaleString()}</b></p>
       <p>Thank you.<br/>${payment.school.name}</p>`
    ).catch((e) => console.error("Payment email failed:", e));
  }
}

/**
 * Confirm a gateway payment: assign its receipt number, flip PENDING → SUCCESS
 * and email the parent.
 *
 * Both the gateway webhook and the browser callback (/paystack/verify) call
 * this, so it must be idempotent: an already-confirmed payment is returned
 * untouched rather than credited or emailed twice. The conditional updateMany
 * is what makes that safe — whichever path arrives second matches no rows.
 */
async function confirmGatewayPayment(reference: string) {
  const payment = await prisma.payment.findUnique({ where: { reference } });
  if (!payment) return null;
  if (payment.status === PaymentStatus.SUCCESS) return payment;

  // nextReceiptNo() is a max+1 read, so a webhook and a callback racing can pick
  // the same number; the unique index rejects the loser, which retries.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const result = await prisma.payment.updateMany({
        where: { id: payment.id, status: PaymentStatus.PENDING },
        data: {
          status: PaymentStatus.SUCCESS,
          paidAt: new Date(),
          receiptNo: payment.receiptNo ?? (await nextReceiptNo(payment.schoolId)),
        },
      });
      // count === 0 means the other path confirmed it first — nothing more to do.
      if (result.count > 0) await notifyParentOfPayment(payment.id);
      return prisma.payment.findUnique({ where: { id: payment.id } });
    } catch (e) {
      const isDuplicateReceipt =
        e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
      if (!isDuplicateReceipt || attempt === 4) throw e;
    }
  }
  return null;
}

// ── Webhooks (mounted with express.raw — see app.ts) ────────────────────────

// POST /payments/webhooks/paystack
router.post(
  "/webhooks/paystack",
  asyncHandler(async (req, res) => {
    const signature = req.headers["x-paystack-signature"] as string | undefined;
    const raw = req.body as Buffer;
    if (!signature) throw ApiError.unauthorized("Invalid webhook signature");

    // With a key per school, the right key has to be chosen before the signature
    // can be checked. The body is untrusted at this point, so it is used only to
    // read the reference and look up which school the payment belongs to — a
    // forged reference simply selects a key that then fails to verify.
    const event = JSON.parse(raw.toString("utf8"));
    const reference = event?.data?.reference as string | undefined;
    if (!reference) return res.json({ received: true });

    const payment = await prisma.payment.findUnique({
      where: { reference },
      select: { schoolId: true },
    });
    // Unknown reference: acknowledge so Paystack stops retrying, but do nothing.
    if (!payment) return res.json({ received: true });

    const secret = await paystackSecretFor(payment.schoolId);
    const expected = secret
      ? crypto.createHmac("sha512", secret).update(raw).digest("hex")
      : null;
    if (!expected || signature !== expected) {
      throw ApiError.unauthorized("Invalid webhook signature");
    }

    if (event.event === "charge.success") {
      await confirmGatewayPayment(reference);
    }
    res.json({ received: true });
  })
);

// POST /payments/webhooks/flutterwave
router.post(
  "/webhooks/flutterwave",
  asyncHandler(async (req, res) => {
    const signature = req.headers["verif-hash"] as string | undefined;
    if (!signature || !env.flutterwave.webhookHash || signature !== env.flutterwave.webhookHash) {
      throw ApiError.unauthorized("Invalid webhook signature");
    }
    const event = JSON.parse((req.body as Buffer).toString("utf8"));
    if (event.event === "charge.completed" && event.data?.status === "successful") {
      await confirmGatewayPayment(event.data.tx_ref as string);
    }
    res.json({ received: true });
  })
);

// ── Authenticated routes ─────────────────────────────────────────────────────
router.use(authenticate, requireActiveSchool);

// GET /payments?studentId=&termId=&q= — payment history
router.get(
  "/",
  asyncHandler(async (req, res) => {
    const { studentId, termId, q } = req.query as Record<string, string | undefined>;
    // Parents/students may only list their own payments
    if (studentId) {
      await assertCanAccessStudent(req, studentId);
    } else if (!(FEE_MANAGERS as string[]).includes(req.auth!.role)) {
      throw ApiError.forbidden();
    }
    const pg = getPagination(req);
    const where = {
      schoolId: currentSchoolId(req),
      ...(studentId ? { studentId } : {}),
      ...(termId ? { termId } : {}),
      ...(q
        ? {
            OR: [
              { receiptNo: { contains: q, mode: "insensitive" as const } },
              { student: { firstName: { contains: q, mode: "insensitive" as const } } },
              { student: { lastName: { contains: q, mode: "insensitive" as const } } },
              { student: { admissionNo: { contains: q, mode: "insensitive" as const } } },
            ],
          }
        : {}),
    };
    const [items, total] = await Promise.all([
      prisma.payment.findMany({
        where,
        include: {
          student: { select: { id: true, firstName: true, lastName: true, admissionNo: true, classRoom: { select: { name: true } } } },
          term: { include: { session: { select: { name: true } } } },
          recordedBy: { select: { firstName: true, lastName: true } },
        },
        orderBy: { paidAt: "desc" },
        skip: pg.skip,
        take: pg.take,
      }),
      prisma.payment.count({ where }),
    ]);
    res.json({ success: true, data: paginated(items, total, pg) });
  })
);

// POST /payments — bursar records an offline payment (cash/transfer/POS/cheque)
router.post(
  "/",
  authorize(...FEE_MANAGERS),
  validate(
    z.object({
      body: z.object({
        studentId: z.string(),
        termId: z.string(),
        amount: z.number().positive(),
        method: z.nativeEnum(PaymentMethod),
        reference: z.string().optional(),
        notes: z.string().optional(),
      }),
    })
  ),
  asyncHandler(async (req, res) => {
    const schoolId = currentSchoolId(req);
    const { studentId, termId } = req.body as { studentId: string; termId: string };

    const [student, term] = await Promise.all([
      prisma.student.findUnique({ where: { id: studentId }, select: { schoolId: true } }),
      prisma.term.findUnique({ where: { id: termId }, select: { schoolId: true } }),
    ]);
    if (!student || student.schoolId !== schoolId) throw ApiError.notFound("Student not found");
    if (!term || term.schoolId !== schoolId) throw ApiError.notFound("Term not found");

    const payment = await prisma.payment.create({
      data: {
        ...req.body,
        schoolId,
        receiptNo: await nextReceiptNo(schoolId),
        status: PaymentStatus.SUCCESS,
        recordedById: req.auth!.sub,
      },
      include: { student: true },
    });
    audit(req, "payment.record", "Payment", payment.id, { amount: req.body.amount, method: req.body.method });
    await notifyParentOfPayment(payment.id);
    res.status(201).json({ success: true, data: payment });
  })
);

// PATCH /payments/:id — correct a recorded payment (offline payments only;
// gateway-confirmed online payments must not be altered)
router.patch(
  "/:id",
  authorize(...FEE_MANAGERS),
  validate(
    z.object({
      body: z.object({
        amount: z.number().positive().optional(),
        method: z.nativeEnum(PaymentMethod).optional(),
        reference: z.string().nullable().optional(),
        notes: z.string().nullable().optional(),
        paidAt: z.coerce.date().optional(),
      }),
    })
  ),
  asyncHandler(async (req, res) => {
    const payment = await prisma.payment.findUnique({ where: { id: req.params.id } });
    if (!payment || payment.schoolId !== currentSchoolId(req)) throw ApiError.notFound("Payment not found");
    if (payment.gateway) {
      throw ApiError.badRequest(
        "Online payments confirmed by the payment gateway cannot be edited. Record a correcting entry instead."
      );
    }
    const before = { amount: Number(payment.amount), method: payment.method };
    const updated = await prisma.payment.update({
      where: { id: payment.id },
      data: req.body,
      include: { student: { select: { firstName: true, lastName: true, admissionNo: true } } },
    });
    audit(req, "payment.update", "Payment", payment.id, {
      before,
      after: { amount: Number(updated.amount), method: updated.method },
    });
    res.json({ success: true, data: updated });
  })
);

// GET /payments/:id/receipt — PDF receipt
router.get(
  "/:id/receipt",
  asyncHandler(async (req, res) => {
    const payment = await prisma.payment.findUnique({
      where: { id: req.params.id },
      include: {
        student: { include: { classRoom: true } },
        term: { include: { session: true } },
        recordedBy: { select: { firstName: true, lastName: true } },
      },
    });
    const schoolId = currentSchoolId(req);
    if (!payment || payment.schoolId !== schoolId) throw ApiError.notFound("Payment not found");
    await assertCanAccessStudent(req, payment.studentId);
    if (!payment.receiptNo || payment.status !== PaymentStatus.SUCCESS) {
      throw ApiError.badRequest("A receipt is only issued once the payment has been confirmed.");
    }

    // The receipt carries the school's own name, logo and stamp, so it must be
    // this payment's school rather than whichever school happens to be first.
    const [school, balance] = await Promise.all([
      prisma.school.findUnique({ where: { id: payment.schoolId } }),
      getFeeBalance(payment.studentId, payment.termId),
    ]);
    if (!school) throw ApiError.notFound("School not configured");

    const pdf = await renderReceipt({
      school: {
        name: school.name,
        motto: school.motto,
        address: school.address,
        phone: school.phone,
        email: school.email,
        logoUrl: school.logoUrl?.startsWith("/")
          ? `${req.protocol}://${req.get("host")}${school.logoUrl}`
          : school.logoUrl,
      },
      receiptNo: payment.receiptNo,
      studentName: `${payment.student.firstName} ${payment.student.lastName}`,
      admissionNo: payment.student.admissionNo,
      className: payment.student.classRoom?.name ?? "—",
      term: payment.term.name,
      session: payment.term.session.name,
      amount: Number(payment.amount),
      method: payment.method,
      reference: payment.reference,
      paidAt: payment.paidAt,
      recordedBy: payment.recordedBy ? `${payment.recordedBy.firstName} ${payment.recordedBy.lastName}` : null,
      balanceAfter: balance.outstanding,
    });
    audit(req, "payment.receipt_download", "Payment", payment.id);
    res
      .setHeader("Content-Type", "application/pdf")
      .setHeader("Content-Disposition", `attachment; filename="receipt-${payment.receiptNo}.pdf"`)
      .send(pdf);
  })
);

// Paystack rejects anything under ₦100, so there is no point starting a
// transaction below it.
export const MIN_ONLINE_PAYMENT = 100;

// POST /payments/paystack/init — parent starts an online card payment
router.post(
  "/paystack/init",
  validate(z.object({ body: z.object({ studentId: z.string(), termId: z.string(), amount: z.number().positive() }) })),
  asyncHandler(async (req, res) => {
    const schoolId = currentSchoolId(req);
    const secret = await paystackSecretFor(schoolId);
    if (!secret) throw ApiError.badRequest("Online payment (Paystack) is not configured");
    const { studentId, termId, amount } = req.body;
    await assertCanAccessStudent(req, studentId);

    const term = await prisma.term.findUnique({ where: { id: termId }, select: { schoolId: true } });
    if (!term || term.schoolId !== schoolId) throw ApiError.notFound("Term not found");

    // Parents choose how much to pay (fees are commonly settled in instalments),
    // so the amount arrives from the browser and cannot be trusted. Bound it
    // here: the page's own checks are a convenience, not a control.
    if (amount < MIN_ONLINE_PAYMENT) {
      throw ApiError.badRequest(`The smallest online payment is NGN ${MIN_ONLINE_PAYMENT.toLocaleString()}.`);
    }
    const balance = await getFeeBalance(studentId, termId);
    if (balance.outstanding <= 0) {
      throw ApiError.badRequest("There is nothing outstanding for this term.");
    }
    if (amount > balance.outstanding) {
      throw ApiError.badRequest(
        `That is more than the outstanding balance of NGN ${balance.outstanding.toLocaleString()}.`
      );
    }

    const user = await prisma.user.findUnique({ where: { id: req.auth!.sub } });
    const reference = `PSK-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;

    const initRes = await fetch("https://api.paystack.co/transaction/initialize", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        email: user!.email,
        amount: Math.round(amount * 100), // kobo
        reference,
        callback_url: env.paymentCallbackUrl,
        metadata: { studentId, termId },
      }),
    });
    const initData = (await initRes.json()) as { status: boolean; data?: { authorization_url: string }; message?: string };
    if (!initRes.ok || !initData.status || !initData.data) {
      throw ApiError.badRequest(`Paystack: ${initData.message ?? "could not initialize payment"}`);
    }

    await prisma.payment.create({
      data: {
        // receiptNo stays null until the gateway confirms — see confirmGatewayPayment
        schoolId,
        studentId,
        termId,
        amount,
        method: PaymentMethod.ONLINE,
        status: PaymentStatus.PENDING,
        reference,
        gateway: "paystack",
      },
    });
    audit(req, "payment.paystack_init", "Payment", reference, { amount });
    res.json({ success: true, data: { authorizationUrl: initData.data.authorization_url, reference } });
  })
);

// GET /payments/paystack/verify?reference= — confirm from the browser callback.
//
// The webhook is the primary confirmation path, but it can be missed (deploy,
// restart, delivery failure). Without a second path the parent has been debited
// while the portal still shows them owing and keeps the report card locked, so
// the fees page calls this when Paystack redirects the parent back.
router.get(
  "/paystack/verify",
  validate(z.object({ query: z.object({ reference: z.string().min(1) }) })),
  asyncHandler(async (req, res) => {
    const schoolId = currentSchoolId(req);
    const reference = req.query.reference as string;

    const payment = await prisma.payment.findUnique({ where: { reference } });
    if (!payment || payment.schoolId !== schoolId) throw ApiError.notFound("Payment not found");
    await assertCanAccessStudent(req, payment.studentId);

    // Verified against this payment's own school key, not the server's.
    const secret = await paystackSecretFor(payment.schoolId);
    if (!secret) throw ApiError.badRequest("Online payment (Paystack) is not configured");

    if (payment.status === PaymentStatus.SUCCESS) {
      return res.json({
        success: true,
        data: { status: payment.status, receiptNo: payment.receiptNo, amount: Number(payment.amount) },
      });
    }

    const verifyRes = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    const verifyData = (await verifyRes.json()) as {
      status: boolean;
      message?: string;
      data?: { status: string; amount: number };
    };
    if (!verifyRes.ok || !verifyData.status || !verifyData.data) {
      throw ApiError.badRequest(`Paystack: ${verifyData.message ?? "could not verify payment"}`);
    }

    const gatewayStatus = verifyData.data.status;
    if (gatewayStatus === "success") {
      // We fixed the amount when initializing, so the customer cannot have
      // changed it. A mismatch means something is wrong — refuse to credit it
      // and let the bursar reconcile by hand rather than book a wrong figure.
      const expectedKobo = Math.round(Number(payment.amount) * 100);
      if (verifyData.data.amount !== expectedKobo) {
        console.error(
          `Paystack amount mismatch on ${reference}: charged ${verifyData.data.amount}, expected ${expectedKobo}`
        );
        throw ApiError.badRequest(
          "The amount confirmed by Paystack does not match this payment. Please contact the bursar's office."
        );
      }
      const confirmed = await confirmGatewayPayment(reference);
      audit(req, "payment.paystack_verify", "Payment", payment.id, { amount: Number(payment.amount) });
      return res.json({
        success: true,
        data: { status: PaymentStatus.SUCCESS, receiptNo: confirmed?.receiptNo ?? null, amount: Number(payment.amount) },
      });
    }

    // "abandoned"/"ongoing" stay PENDING so a retry can still complete them.
    if (gatewayStatus === "failed" || gatewayStatus === "reversed") {
      await prisma.payment.updateMany({
        where: { id: payment.id, status: PaymentStatus.PENDING },
        data: { status: PaymentStatus.FAILED },
      });
      return res.json({ success: true, data: { status: PaymentStatus.FAILED, receiptNo: null, amount: Number(payment.amount) } });
    }
    res.json({ success: true, data: { status: PaymentStatus.PENDING, receiptNo: null, amount: Number(payment.amount) } });
  })
);

// POST /payments/flutterwave/init
router.post(
  "/flutterwave/init",
  validate(z.object({ body: z.object({ studentId: z.string(), termId: z.string(), amount: z.number().positive() }) })),
  asyncHandler(async (req, res) => {
    if (!env.flutterwave.secret) throw ApiError.badRequest("Online payment (Flutterwave) is not configured");
    const schoolId = currentSchoolId(req);
    const { studentId, termId, amount } = req.body;
    await assertCanAccessStudent(req, studentId);

    const [term, school] = await Promise.all([
      prisma.term.findUnique({ where: { id: termId }, select: { schoolId: true } }),
      prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } }),
    ]);
    if (!term || term.schoolId !== schoolId) throw ApiError.notFound("Term not found");

    const user = await prisma.user.findUnique({ where: { id: req.auth!.sub } });
    const txRef = `FLW-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;

    const initRes = await fetch("https://api.flutterwave.com/v3/payments", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.flutterwave.secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        tx_ref: txRef,
        amount,
        currency: "NGN",
        redirect_url: env.paymentCallbackUrl,
        customer: { email: user!.email, name: `${user!.firstName} ${user!.lastName}` },
        meta: { studentId, termId },
        customizations: { title: `${school?.name ?? "School"} — School Fees` },
      }),
    });
    const initData = (await initRes.json()) as { status: string; data?: { link: string }; message?: string };
    if (!initRes.ok || initData.status !== "success" || !initData.data) {
      throw ApiError.badRequest(`Flutterwave: ${initData.message ?? "could not initialize payment"}`);
    }

    await prisma.payment.create({
      data: {
        // receiptNo stays null until the gateway confirms — see confirmGatewayPayment
        schoolId,
        studentId,
        termId,
        amount,
        method: PaymentMethod.ONLINE,
        status: PaymentStatus.PENDING,
        reference: txRef,
        gateway: "flutterwave",
      },
    });
    audit(req, "payment.flutterwave_init", "Payment", txRef, { amount });
    res.json({ success: true, data: { authorizationUrl: initData.data.link, reference: txRef } });
  })
);

// GET /payments/reports/summary?termId= — financial report for bursar/admin
router.get(
  "/reports/summary",
  authorize(...FEE_MANAGERS),
  asyncHandler(async (req, res) => {
    const schoolId = currentSchoolId(req);
    const termId = req.query.termId as string | undefined;
    const term = termId
      ? await prisma.term.findUnique({ where: { id: termId } })
      : await prisma.term.findFirst({ where: { isCurrent: true, schoolId } });
    if (!term || term.schoolId !== schoolId) throw ApiError.badRequest("No current term configured");

    // Term ids are unique across schools, so termId alone would usually be
    // enough — but this is the school's money report, and it states the school
    // filter rather than relying on ids never colliding.
    const [byMethod, total, recent] = await Promise.all([
      prisma.payment.groupBy({
        by: ["method"],
        where: { schoolId, termId: term.id, status: PaymentStatus.SUCCESS },
        _sum: { amount: true },
        _count: { _all: true },
      }),
      prisma.payment.aggregate({
        where: { schoolId, termId: term.id, status: PaymentStatus.SUCCESS },
        _sum: { amount: true },
        _count: { _all: true },
      }),
      prisma.payment.findMany({
        where: { schoolId, termId: term.id, status: PaymentStatus.SUCCESS },
        include: { student: { select: { firstName: true, lastName: true, admissionNo: true } } },
        orderBy: { paidAt: "desc" },
        take: 10,
      }),
    ]);
    res.json({
      success: true,
      data: {
        termId: term.id,
        totalCollected: Number(total._sum.amount ?? 0),
        paymentCount: total._count._all,
        byMethod: byMethod.map((m) => ({ method: m.method, total: Number(m._sum.amount ?? 0), count: m._count._all })),
        recent,
      },
    });
  })
);

export default router;
