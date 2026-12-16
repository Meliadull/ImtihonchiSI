import { Router } from 'express';
import { z } from 'zod';
import { parse, requireAuth, requireRole, user } from '../http.js';
import { audit } from '../services/audit.js';
import { currentRules, normalizeRules, PROCTOR_RULES, rulesInfo, saveRules } from '../services/proctoring.js';

export const proctoringRouter = Router();
proctoringRouter.use(requireAuth);

/** Everyone may see the rules (students too: they take the tests under them). */
proctoringRouter.get('/', (_req, res) => res.json(rulesInfo()));

proctoringRouter.put('/', requireRole('admin'), (req, res) => {
  const { rules } = parse(z.object({ rules: z.record(z.string(), z.enum(['off', 'block', 'violation'])) }), req.body);
  for (const [id, mode] of Object.entries(rules)) {
    const r = PROCTOR_RULES.find((x) => x.id === id);
    if (!r || !r.modes.includes(mode)) {
      res.status(400).json({ error: 'invalid_rule', details: { id, mode } });
      return;
    }
  }
  // Rules not sent keep their current mode.
  const changed = saveRules(normalizeRules({ ...currentRules(), ...rules }), user(req).id);
  if (Object.keys(changed).length) audit(req, 'proctoring.update', { entityType: 'settings', entityId: 'proctoring', metadata: changed });
  res.json(rulesInfo());
});
