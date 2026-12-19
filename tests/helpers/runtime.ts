import {expect, Page, Request} from "@playwright/test";
import {mkdir} from "node:fs/promises";
import {homedir} from "node:os";
import path from "node:path";
import {IWorkspaceInfo, SiyuanAPI} from "./siyuanAPI";

export const DEFAULT_BASE_URL = "http://127.0.0.1:6807";
export const DEFAULT_TEST_WORKSPACE = path.join(homedir(), "SiYuan-Testing");

export const getBaseURL = () => process.env.SIYUAN_BASE_URL || DEFAULT_BASE_URL;
export const getExpectedWorkspace = () =>
    process.env.SIYUAN_EXPECT_WORKSPACE?.trim() || DEFAULT_TEST_WORKSPACE;

const normalizeWorkspace = (value: string) =>
    value.replace(/\\/g, "/").replace(/\/+$/, "").toLocaleLowerCase();

export const validateTestTarget = async (api: SiyuanAPI, baseURL: string) => {
    const target = new URL(baseURL);
    const isLoopback = ["127.0.0.1", "localhost", "::1"].includes(target.hostname);
    if (!isLoopback && process.env.SIYUAN_ALLOW_REMOTE !== "1") {
        throw new Error(
            `Refusing to run against non-loopback target ${target.origin}. ` +
            "Set SIYUAN_ALLOW_REMOTE=1 only when this is an intentional test instance.",
        );
    }

    const configuredWorkspace = process.env.SIYUAN_EXPECT_WORKSPACE?.trim();
    if (!isLoopback && !configuredWorkspace) {
        throw new Error("SIYUAN_EXPECT_WORKSPACE is required for a remote test target.");
    }
    const expectedWorkspace = isLoopback ? DEFAULT_TEST_WORKSPACE : getExpectedWorkspace();
    if (isLoopback) {
        if (configuredWorkspace &&
            normalizeWorkspace(configuredWorkspace) !== normalizeWorkspace(DEFAULT_TEST_WORKSPACE)) {
            throw new Error(
                `Local tests only use ${DEFAULT_TEST_WORKSPACE}; remove SIYUAN_EXPECT_WORKSPACE instead of ` +
                "creating another workspace.",
            );
        }
        await mkdir(expectedWorkspace, {recursive: true});
    }
    let workspaceInfo: IWorkspaceInfo | undefined;
    await expect.poll(async () => {
        try {
            workspaceInfo = await api.getWorkspaceInfo();
            return true;
        } catch {
            return false;
        }
    }, {
        message: `waiting for SiYuan at ${target.origin}`,
        timeout: 15000,
    }).toBe(true);
    if (!workspaceInfo) {
        throw new Error(`SiYuan at ${target.origin} did not return workspace information.`);
    }

    // Windows 内核返回反斜杠路径，统一为正斜杠后再比较，避免分隔符差异导致误判
    if (normalizeWorkspace(workspaceInfo.workspaceDir) !== normalizeWorkspace(expectedWorkspace)) {
        throw new Error(
            `SiYuan is using workspace ${workspaceInfo.workspaceDir}, expected ${expectedWorkspace}.`,
        );
    }

    console.log(`[siyuan-testing] Target ${target.origin}, workspace ${workspaceInfo.workspaceDir}, ` +
        `version ${workspaceInfo.siyuanVer}`);
    return workspaceInfo;
};

export const openWorkspace = async (page: Page, path = "/") => {
    const frontend = process.env.SIYUAN_ELECTRON_APP_DIR ? "app" : "desktop";
    const target = path === "/" || path.startsWith("/?") ? `/stage/build/${frontend}/${path.slice(1)}` : path;
    const url = new URL(target, process.env.SIYUAN_ELECTRON_ORIGIN || getBaseURL());
    const stylesheetFailures = new Map<string, string>();
    const onFailed = (request: Request) => {
        const failedURL = new URL(request.url());
        const error = request.failure()?.errorText;
        if (failedURL.origin === url.origin && request.resourceType() === "stylesheet" &&
            /^\/stage\/build\/(?:desktop|app)\/base\.[^/]+\.css$/.test(failedURL.pathname) &&
            error && ["net::ERR_NO_BUFFER_SPACE", "net::ERR_CONNECTION_RESET"].includes(error)) {
            stylesheetFailures.set(failedURL.pathname, error);
        }
    };
    page.on("requestfailed", onFailed);
    try {
        await page.goto(url.href);
        if (stylesheetFailures.size) {
            console.warn("[siyuan-testing] Retrying workspace navigation after a transient base stylesheet failure",
                [...stylesheetFailures]);
            const failedStylesheets = [...stylesheetFailures.keys()];
            stylesheetFailures.clear();
            await page.goto(url.href);
            const missingStylesheets = await page.evaluate(paths => {
                const loaded = new Set(Array.from(document.styleSheets, sheet => sheet.href));
                return paths.filter(path => !loaded.has(new URL(path, location.origin).href));
            }, failedStylesheets);
            if (stylesheetFailures.size || missingStylesheets.length) {
                throw new Error(`Workspace base stylesheet failed after one reload: ${JSON.stringify({
                    failures: [...stylesheetFailures], missing: missingStylesheets,
                })}`);
            }
        }
    } finally {
        page.off("requestfailed", onFailed);
    }
    await expect(page.locator("#barSearch")).toBeVisible({timeout: 30000});
    await expect.poll(async () => {
        try {
            return await page.evaluate(() => {
                const runtime = window.siyuan as typeof window.siyuan & {ws?: {ws?: WebSocket}};
                return runtime.ws?.ws?.readyState;
            });
        } catch (error) {
            if (error instanceof Error && error.message.includes("Execution context was destroyed")) return undefined;
            throw error;
        }
    }, {message: "waiting for the main kernel WebSocket", timeout: 15000}).toBe(1);
    await expect(page.locator("#errorLog")).toHaveCount(0);
    const dialog = page.locator('[data-key="dialog-changelog"]');
    if (await dialog.isVisible()) {
        await dialog.locator(".b3-dialog__scrim").click({force: true});
        await expect(dialog).toHaveCount(0);
    }
};

export const showDock = async (page: Page) => {
    const initiallyHidden = await page.evaluate(() => window.siyuan.config.uiLayout.hideDock);
    if (initiallyHidden) {
        await page.locator("#barDock").click();
        await expect.poll(() => page.evaluate(() => window.siyuan.config.uiLayout.hideDock)).toBe(false);
    }

    return async () => {
        if (page.isClosed()) {
            return;
        }
        const hidden = await page.evaluate(() => window.siyuan.config.uiLayout.hideDock);
        if (hidden !== initiallyHidden) {
            await page.locator("#barDock").click();
            await expect.poll(() => page.evaluate(() => window.siyuan.config.uiLayout.hideDock))
                .toBe(initiallyHidden);
        }
    };
};

export const showFileTree = async (page: Page) => {
    const restoreDock = await showDock(page);
    const fileTree = page.locator(".sy__file");
    const fileTreeLogo = fileTree.locator(".block__logo:visible");
    const fileDockItem = page.locator('.dock__item[data-type="file"]').first();
    const initiallyVisible = await fileTreeLogo.isVisible();
    const dockItems = fileDockItem.locator("xpath=parent::*");
    // 在同一次 DOM 读取中获取可选的活动项，避免焦点变化后继续等待已消失的节点。
    const previousDockType = await dockItems.evaluate(element =>
        element.querySelector(".dock__item--activefocus")?.getAttribute("data-type") ?? null);
    if (!initiallyVisible) {
        await fileDockItem.click();
        if (!await fileTreeLogo.isVisible()) {
            await fileDockItem.click();
        }
        await expect(fileTreeLogo).toBeVisible();
    }

    return async () => {
        try {
            if (!initiallyVisible) {
                if (previousDockType && previousDockType !== "file") {
                    await dockItems.locator(`.dock__item[data-type="${previousDockType}"]`).click();
                    await expect(fileTreeLogo).toBeHidden();
                } else if (await fileTreeLogo.isVisible()) {
                    await fileDockItem.click();
                    await expect(fileTreeLogo).toBeHidden();
                }
            }
        } finally {
            await restoreDock();
        }
    };
};
