import { Router } from 'express';
import { z } from 'zod';
import { parse, requireAuth, requireRole, user } from '../http.js';
import { audit } from '../services/audit.js';
import {
  currentLimits,
  currentPreview,
  currentRules,
  LIMIT_DEFAULTS,
  LIMIT_MAX,
  LIMIT_MIN,
  normalizeLimits,
  normalizeRules,
  PROCTOR_RULES,
  rulesInfo,
  saveRules,
} from '../services/proctoring.js';

export const proctoringRouter = Router();
proctoringRouter.use(requireAuth);

/** Everyone may see the rules (students too: they take the tests under them). */
proctoringRouter.get('/', (_req, res) => res.json(rulesInfo()));

proctoringRouter.put('/', requireRole('admin'), (req, res) => {
  const { rules, limits, cameraPreview } = parse(
    z.object({
      rules: z.record(z.string(), z.enum(['off', 'block', 'violation', 'log'])).default({}),
      limits: z.record(z.string(), z.number().int().min(LIMIT_MIN).max(LIMIT_MAX)).optional(),
      cameraPreview: z.boolean().optional(),
    }),
    req.body,
  );
  for (const id of Object.keys(limits ?? {})) {
    if (!(id in LIMIT_DEFAULTS)) {
      res.status(400).json({ error: 'invalid_rule', details: { id } });
      return;
    }
  }
  for (const [id, mode] of Object.entries(rules)) {
    const r = PROCTOR_RULES.find((x) => x.id === id);
    if (!r || !r.modes.includes(mode)) {
      res.status(400).json({ error: 'invalid_rule', details: { id, mode } });
      return;
    }
  }
  // Rules not sent keep their current mode.
  const changed = saveRules(normalizeRules({ ...currentRules(), ...rules }), user(req).id, normalizeLimits({ ...currentLimits(), ...limits }), cameraPreview ?? currentPreview());
  if (Object.keys(changed).length) audit(req, 'proctoring.update', { entityType: 'settings', entityId: 'proctoring', metadata: changed });
  res.json(rulesInfo());
});
