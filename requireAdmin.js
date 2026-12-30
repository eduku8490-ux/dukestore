const admin = require('firebase-admin');

async function requireAdmin(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const bearerToken = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : null;

    const cookieHeader = req.headers.cookie || '';
    const cookieMatch = cookieHeader.match(/(?:^|;\s*)dukes_admin_token=([^;]+)/);
    const cookieToken = cookieMatch ? decodeURIComponent(cookieMatch[1]) : null;

    const token = bearerToken || cookieToken;
    if (!token) {
      return res.status(401).json({ error: 'Admin authentication required.' });
    }

    const decoded = await admin.auth().verifyIdToken(token, true);
    if (!decoded.admin) {
      return res.status(403).json({ error: 'Admin privileges required.' });
    }

    req.adminUser = decoded;
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired admin session.' });
  }
}

module.exports = requireAdmin;
