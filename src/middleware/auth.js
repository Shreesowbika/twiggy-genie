import { verifyToken, formatUserRow } from '../utils/auth.js';

/**
 * Extracts and verifies the Bearer token, then loads the authenticated user from DB.
 * Never trusts client-supplied user IDs.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function authenticateRequest(db, authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  const payload = verifyToken(token);
  if (!payload?.sub) {
    return null;
  }
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub);
  return formatUserRow(row);
}

export function requireAuth(db) {
  return (req, res, next) => {
    const user = authenticateRequest(db, req.headers.authorization);
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized: missing or invalid bearer token' });
    }
    req.user = user;
    next();
  };
}
