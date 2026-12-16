/**
 * TD-WMS Phase 1 — Feature-Flag-Controlled Public Workshop API Router
 *
 * Mounted at /api/workshops.
 * Endpoints:
 *   GET  /api/workshops                         - Paginated published workshops
 *   GET  /api/workshops/:slug                   - Published workshop details
 *   GET  /api/workshops/:slug/form              - Active versioned registration form
 *   GET  /api/workshops/:slug/availability      - Live registration availability & seat count
 *   POST /api/workshops/:slug/register          - Transactional registration with Idempotency-Key
 *   POST /api/workshops/:slug/confirmation-lookup - Opaque token confirmation lookup (body only, no-store)
 */

import express, { Request, Response, NextFunction } from 'express';
import { rateLimit } from 'express-rate-limit';
import { DatabaseUnavailableError, isDatabaseUnavailableError } from '../../../db/pool';
import { WorkshopDomainError } from '../errors';
import {
  confirmationLookupSchema,
  publicWorkshopListQuerySchema,
  slugParamSchema,
} from '../validators';
import {
  getPublishedWorkshopAvailabilityBySlug,
  getPublishedWorkshopDetailBySlug,
  getPublishedWorkshopFormBySlug,
  listPublishedWorkshops,
} from '../repositories/workshopRepository';
import { lookupConfirmationByToken } from '../repositories/registrationRepository';
import { registerForWorkshop } from '../services/registrationService';
import {
  academyHostGuard,
  requireWorkshopFeatureEnabled,
  workshopCorsMiddleware,
} from '../middleware/hostGuard';

function parseSlugParam(rawSlug: unknown): string {
  const parsed = slugParamSchema.safeParse(rawSlug);
  if (!parsed.success) {
    throw new WorkshopDomainError(400, 'INVALID_WORKSHOP_SLUG', 'Invalid workshop identifier.');
  }
  return parsed.data;
}

function setSensitiveNoStoreHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

export function createPublicWorkshopsRouter(): express.Router {
  const router = express.Router();

  router.use(workshopCorsMiddleware);
  router.use(academyHostGuard);
  router.use(requireWorkshopFeatureEnabled);

  const isTestEnv = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';

  const registrationRateLimiter = rateLimit({
    windowMs: 10 * 60 * 1000, // 10 minutes
    max: isTestEnv ? 500 : 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many registration attempts. Please wait a few minutes and try again.',
      code: 'RATE_LIMIT_EXCEEDED',
    },
  });

  const confirmationRateLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: isTestEnv ? 500 : 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many confirmation requests. Please try again shortly.',
      code: 'RATE_LIMIT_EXCEEDED',
    },
  });

  // GET /api/workshops
  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = publicWorkshopListQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new WorkshopDomainError(400, 'INVALID_QUERY_PARAMETERS', 'Invalid listing filters.');
      }
      const result = await listPublishedWorkshops(parsed.data);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/workshops/:slug
  router.get('/:slug', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const slug = parseSlugParam(req.params.slug);
      const workshop = await getPublishedWorkshopDetailBySlug(slug);
      res.status(200).json({ workshop });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/workshops/:slug/form
  router.get('/:slug/form', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const slug = parseSlugParam(req.params.slug);
      const form = await getPublishedWorkshopFormBySlug(slug);
      res.status(200).json({ form });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/workshops/:slug/availability
  router.get('/:slug/availability', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const slug = parseSlugParam(req.params.slug);
      const availability = await getPublishedWorkshopAvailabilityBySlug(slug);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ availability });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/workshops/:slug/register
  router.post(
    '/:slug/register',
    registrationRateLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        setSensitiveNoStoreHeaders(res);
        const slug = parseSlugParam(req.params.slug);
        const idempotencyKey = req.header('Idempotency-Key') || undefined;

        const result = await registerForWorkshop({
          slug,
          rawBody: req.body,
          idempotencyKeyHeader: idempotencyKey,
        });

        res.status(result.httpStatus).json({
          success: true,
          idempotentReplay: result.idempotentReplay,
          registration: {
            registrationRef: result.registrationRef,
            registrationStatus: result.registrationStatus,
            confirmationToken: result.confirmationToken,
            confirmationTokenExpiresAt: result.confirmationTokenExpiresAt,
            workshopCode: result.workshopCode,
            workshopSlug: result.workshopSlug,
            workshopTitle: result.workshopTitle,
            isPaid: result.isPaid,
            expectedAmountPaise: result.expectedAmountPaise,
            currency: result.currency,
            paymentInstructions: result.paymentInstructions,
            holdExpiresAt: result.holdExpiresAt,
          },
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/workshops/:slug/confirmation-lookup
  // Uses POST JSON body so opaque confirmation tokens never enter URLs, logs, or Referer headers.
  router.post(
    '/:slug/confirmation-lookup',
    confirmationRateLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        setSensitiveNoStoreHeaders(res);
        const slug = parseSlugParam(req.params.slug);
        const parsed = confirmationLookupSchema.safeParse(req.body);
        if (!parsed.success) {
          throw new WorkshopDomainError(
            400,
            'INVALID_CONFIRMATION_TOKEN',
            'A valid confirmation token is required.'
          );
        }

        const confirmation = await lookupConfirmationByToken(slug, parsed.data.confirmationToken);
        res.status(200).json({ confirmation });
      } catch (err) {
        next(err);
      }
    }
  );

  // Safe error boundary: never leak SQL errors, connection strings, stack traces, or paths
  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof WorkshopDomainError) {
      res.status(err.statusCode).json({
        error: err.message,
        code: err.code,
        ...(err.fieldErrors ? { fieldErrors: err.fieldErrors } : {}),
      });
      return;
    }

    if (err instanceof DatabaseUnavailableError || isDatabaseUnavailableError(err)) {
      res.status(503).json({
        error: 'Workshop service is temporarily unavailable. Please try again shortly.',
        code: 'DATABASE_UNAVAILABLE',
      });
      return;
    }

    console.error(
      '[TD-WMS API Error]',
      err instanceof Error ? err.name : 'UnknownError'
    );
    res.status(500).json({
      error: 'An unexpected error occurred while processing your request.',
      code: 'INTERNAL_SERVER_ERROR',
    });
  });

  return router;
}
