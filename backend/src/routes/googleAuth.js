import { Router } from "express";
import { exchangeCodeForTokens, getAuthUrl } from "../services/calendar/googleCalendarClient.js";

const router = Router();

router.get("/google", async (_req, res, next) => {
  try {
    const authUrl = await getAuthUrl();
    res.redirect(authUrl);
  } catch (error) {
    next(error);
  }
});

router.get("/google/callback", async (req, res, next) => {
  try {
    const code = req.query.code;
    if (!code) {
      return res.status(400).send("Missing OAuth code.");
    }

    await exchangeCodeForTokens(code);
    return res.send("Google Calendar connected. You can close this tab.");
  } catch (error) {
    next(error);
  }
});

export default router;
