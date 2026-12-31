/**
 * Auth controller — HTTP boundary only: parse request, call service,
 * shape response envelope. No business logic lives here.
 */
export class AuthController {
  /**
   * @param {import('./auth-service.js').AuthService} service
   */
  constructor(service) {
    this.service = service;
  }

  /** POST /auth/register */
  register = async (req, res, next) => {
    try {
      const result = await this.service.registerOrganization({
        input: req.body,
        ip: req.ip,
        requestId: req.requestId,
      });
      res.status(201).json({ data: result });
    } catch (err) {
      next(err);
    }
  };

  /** POST /auth/login */
  login = async (req, res, next) => {
    try {
      const result = await this.service.login({
        ...req.body,
        ip: req.ip,
        userAgent: req.get('user-agent'),
        requestId: req.requestId,
      });
      res.json({ data: result });
    } catch (err) {
      next(err);
    }
  };

  /** POST /auth/pin/login */
  pinLogin = async (req, res, next) => {
    try {
      const result = await this.service.pinLogin({
        ...req.body,
        ip: req.ip,
        userAgent: req.get('user-agent'),
        requestId: req.requestId,
      });
      res.json({ data: result });
    } catch (err) {
      next(err);
    }
  };

  /** POST /auth/refresh */
  refresh = async (req, res, next) => {
    try {
      const result = await this.service.refresh({
        refreshToken: req.body.refreshToken,
        ip: req.ip,
      });
      res.json({ data: result });
    } catch (err) {
      next(err);
    }
  };

  /** POST /auth/logout */
  logout = async (req, res, next) => {
    try {
      await this.service.logout({ session: { id: req.auth.sessionId } });
      res.json({ data: { loggedOut: true } });
    } catch (err) {
      next(err);
    }
  };

  /** POST /auth/logout-all */
  logoutAll = async (req, res, next) => {
    try {
      await this.service.logoutAll({
        userId: req.auth.userId,
        exceptSessionId: req.auth.sessionId,
      });
      res.json({ data: { loggedOut: true } });
    } catch (err) {
      next(err);
    }
  };

  /** GET /auth/sessions */
  listSessions = async (req, res, next) => {
    try {
      const sessions = await this.service.listSessions({ userId: req.auth.userId });
      res.json({
        data: sessions.map((s) => ({ ...s, isCurrent: s.id === req.auth.sessionId })),
      });
    } catch (err) {
      next(err);
    }
  };

  /** DELETE /auth/sessions/:id */
  revokeSession = async (req, res, next) => {
    try {
      await this.service.revokeSession({
        userId: req.auth.userId,
        sessionId: req.params.id,
      });
      res.json({ data: { revoked: true } });
    } catch (err) {
      next(err);
    }
  };

  /** POST /auth/password/forgot */
  forgotPassword = async (req, res, next) => {
    try {
      const result = await this.service.requestPasswordReset({
        ...req.body,
        requestId: req.requestId,
      });
      res.json({ data: result });
    } catch (err) {
      next(err);
    }
  };

  /** POST /auth/password/reset */
  resetPassword = async (req, res, next) => {
    try {
      await this.service.resetPassword({
        token: req.body.token,
        newPassword: req.body.newPassword,
        ip: req.ip,
      });
      res.json({ data: { reset: true } });
    } catch (err) {
      next(err);
    }
  };

  /** POST /auth/password/change */
  changePassword = async (req, res, next) => {
    try {
      await this.service.changePassword({
        auth: req.auth,
        currentPassword: req.body.currentPassword,
        newPassword: req.body.newPassword,
        ip: req.ip,
      });
      res.json({ data: { changed: true } });
    } catch (err) {
      next(err);
    }
  };
}
