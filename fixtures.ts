// fixture/fixtures.ts
// Fix for Maximo "You have reached the maximum number of sessions allowed for a user".
//
// Cause: that message comes from Maximo's mxe.webclient.maxUISessionsPerHttpSession
// limit (UI sessions per ONE login session). Every page load / popup opens a new
// UI session, and closing the browser does not free it. auth.setup.ts kept the
// SAME login session alive across all tests and runs, so UI sessions piled up.
//
// Fix: each worker logs in fresh (TOTP), runs a few tests, logs out (which frees
// all its UI sessions), logs in again, and logs out once more at the end.
import { test as base, expect, BrowserContext, Page, Browser } from '@playwright/test';
import { LogInPage } from '../com.slb.pageobjects/LogInPage';
import { config } from '../com.slb.config/env.config';

// How many tests share one login before we log out and log in again.
// Keep it well below the Maximo limit (default 10 UI sessions per login).
const TESTS_PER_LOGIN = Number(process.env.MX_TESTS_PER_LOGIN ?? '4');

type MaximoSession = {
  context: BrowserContext;
  page: Page;
  testsRun: number;
};

type WorkerFixtures = { mxSession: MaximoSession };
type TestFixtures = { mxPage: Page };

async function openAndLogin(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  // A context created here does not pick up the config "use" options,
  // so pass the ones your tests rely on.
  const context = await browser.newContext({
    baseURL: config.baseURL,
    viewport: null,
    ignoreHTTPSErrors: true,
    acceptDownloads: true,
    bypassCSP: true,
  });
  const page = await context.newPage();
  const loginPage = new LogInPage(page);
  console.log('LOGIN');
  await loginPage.URLgoto();
  await loginPage.validLogIn();
  return { context, page };
}

async function logoutAndClose(session: MaximoSession): Promise<void> {
  console.log(`LOGOUT (after ${session.testsRun} tests)`);
  try {
    await new LogInPage(session.page).logout();
  } catch (error) {
    console.warn('Logout failed; session will expire on its own:', error);
  }
  await session.context.close();
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  // ---- Worker level: one live Maximo login, logged out when the worker ends ----
  mxSession: [async ({ browser }, use) => {
    const session: MaximoSession = { ...(await openAndLogin(browser)), testsRun: 0 };
    await use(session);
    await logoutAndClose(session);
  }, { scope: 'worker' }],

  // ---- Test level: hands each test the shared page, recycling the login when needed ----
  mxPage: async ({ browser, mxSession }, use, testInfo) => {
    if (mxSession.testsRun >= TESTS_PER_LOGIN) {
      await logoutAndClose(mxSession);
      const fresh = await openAndLogin(browser);
      mxSession.context = fresh.context;
      mxSession.page = fresh.page;
      mxSession.testsRun = 0;
    }
    mxSession.testsRun++;

    await use(mxSession.page); // <-- the test runs here

    // Config's screenshot: 'only-on-failure' only covers Playwright's default
    // page, so attach the failure screenshot for the shared page here.
    if (testInfo.status !== testInfo.expectedStatus) {
      await testInfo.attach('screenshot-on-failure', {
        body: await mxSession.page.screenshot({ fullPage: true }),
        contentType: 'image/png',
      });
    }

    // Close popups/extra tabs the test opened (e.g. asset template popup).
    for (const p of mxSession.context.pages()) {
      if (p !== mxSession.page) await p.close({ runBeforeUnload: true }).catch(() => {});
    }
  },
});

export { expect };
