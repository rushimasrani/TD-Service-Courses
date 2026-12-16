/**
 * TD-WMS Phase 1 — Default-Deny Admin API Guard
 *
 * Mounted at /api/admin during Phase 1 so NO unauthenticated administrative
 * endpoints exist as temporary placeholders before Phase 2 authentication,
 * MFA, CSRF, and RBAC are implemented.
 */

import express, { Request, Response } from 'express';
import {
  academyHostGuard,
  requireWorkshopFeatureEnabled,
  workshopCorsMiddleware,
} from '../middleware/hostGuard';

export function createAdminPhase1GuardRouter(): express.Router {
  const router = express.Router();

  router.use(workshopCorsMiddleware);
  router.use(academyHostGuard);
  router.use(requireWorkshopFeatureEnabled);

  // Reject every admin route by default until Phase 2 auth & RBAC are approved and implemented
  router.use((_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(401).json({
      error: 'Authentication is required to access administrative endpoints.',
      code: 'ADMIN_AUTH_REQUIRED',
    });
  });

  return router;
}
