// bot.js
// Safe Sabarimala page diagnostic for Playwright.
// This script ONLY opens the login page, identifies the visible page state,
// records diagnostics, and stops if human verification/security checks appear.
// It does not automate login, booking, wishlist changes, checkout, or payment.

const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

const LOGIN_URL = "https://sabarimalaonline.org/#/login";
const TIMEOUT_MS = 30000;
const POLL_INTERVAL_MS = 1000;
const DEBUG_DIR = path.join(__dirname, "debug");

function log(message) {
    console.log(`[${new Date().toLocaleTimeString()}] ${message}`);
}

async function getPageText(page) {
    return page.locator("body")
        .innerText({ timeout: 3000 })
        .catch(() => "");
}

async function inspectPage(page) {
    const title = await page.title().catch(() => "");
    const url = page.url();
    const bodyText = await getPageText(page);

    const verificationPattern =
        /captcha|verify you are human|human verification|security challenge|aws waf|robot check|access denied/i;

    const humanVerificationRequired =
        verificationPattern.test(`${title}\n${bodyText}`);

    const emailVisible = await page.locator("#email")
        .isVisible()
        .catch(() => false);

    const passwordVisible = await page.locator("#password")
        .isVisible()
        .catch(() => false);

    const routeVisible = await page.locator('select[name="reportingPlace"]')
        .isVisible()
        .catch(() => false);

    const homeNavigationVisible = await page.locator("#container")
        .isVisible()
        .catch(() => false);

    let state = "UNKNOWN";

    if (humanVerificationRequired) {
        state = "HUMAN_VERIFICATION_REQUIRED";
    } else if (emailVisible && passwordVisible) {
        state = "LOGIN_FORM";
    } else if (routeVisible) {
        state = "DARSHAN_PAGE";
    } else if (homeNavigationVisible) {
        state = "HOME_PAGE";
    }

    return {
        state,
        title,
        url,
        emailVisible,
        passwordVisible,
        routeVisible,
        homeNavigationVisible,
        bodyText: bodyText.slice(0, 2000)
    };
}

async function waitForPageState(page) {
    const start = Date.now();

    while (Date.now() - start < TIMEOUT_MS) {
        const result = await inspectPage(page);

        if (result.state !== "UNKNOWN") {
            return result;
        }

        await page.waitForTimeout(POLL_INTERVAL_MS);
    }

    return inspectPage(page);
}

async function main() {
    fs.mkdirSync(DEBUG_DIR, { recursive: true });

    let browser;

    try {
        log("Launching Chromium...");
        browser = await chromium.launch({
            headless: process.env.HEADLESS !== "0",
            args: [
                "--disable-dev-shm-usage",
                "--disable-gpu",
                "--disable-extensions",
                "--disable-background-networking",
                "--no-first-run",
                "--mute-audio"
            ]
        });

        const context = await browser.newContext({
            viewport: { width: 1365, height: 900 }
        });

        const page = await context.newPage();
        page.setDefaultTimeout(TIMEOUT_MS);
        page.setDefaultNavigationTimeout(TIMEOUT_MS);

        page.on("pageerror", error => {
            log(`Page JavaScript error: ${error.message}`);
        });

        page.on("requestfailed", request => {
            log(`Request failed: ${request.method()} ${request.url()} - ${request.failure()?.errorText || "unknown"}`);
        });

        log(`Opening ${LOGIN_URL}`);

        await page.goto(LOGIN_URL, {
            waitUntil: "domcontentloaded",
            timeout: TIMEOUT_MS
        });

        log("Waiting for the page to render...");
        await page.waitForTimeout(3000);

        const result = await waitForPageState(page);

        const screenshotPath = path.join(DEBUG_DIR, "login-diagnostic.png");
        await page.screenshot({
            path: screenshotPath,
            fullPage: true
        }).catch(error => {
            log(`Screenshot failed: ${error.message}`);
        });

        log(`Detected state: ${result.state}`);
        log(`Current URL: ${result.url}`);
        log(`Page title: ${result.title}`);
        log(`Email field visible: ${result.emailVisible}`);
        log(`Password field visible: ${result.passwordVisible}`);
        log(`Darshan route field visible: ${result.routeVisible}`);
        log(`Home navigation visible: ${result.homeNavigationVisible}`);

        if (result.bodyText) {
            log(`Visible page text:\n${result.bodyText}`);
        }

        log(`Screenshot: ${screenshotPath}`);

        if (result.state === "HUMAN_VERIFICATION_REQUIRED") {
            log("STOP: The website requires human verification. Complete it manually in an approved browser session.");
            process.exitCode = 2;
        } else if (result.state === "UNKNOWN") {
            log("STOP: No known page state was detected. Review the screenshot and diagnostics.");
            process.exitCode = 1;
        } else {
            log("Diagnostic completed. No login or booking actions were performed.");
        }

        await context.close();
    } catch (error) {
        log(`Diagnostic error: ${error.stack || error.message}`);
        process.exitCode = 1;
    } finally {
        if (browser) {
            await browser.close().catch(() => {});
        }
    }
}

main();
