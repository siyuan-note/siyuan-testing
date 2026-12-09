import {BrowserContext, Locator, Page} from "@playwright/test";
import {expect, test} from "./fixtures";
import {dragSelectTableCells as dragSelectCells} from "./helpers/tableSelection";
import {PRIMARY_MODIFIER, REDO_SHORTCUT, UNDO_SHORTCUT} from "./helpers/keyboard";
import {SiyuanAPI} from "./helpers/siyuanAPI";
import {getDocumentEditor} from "./helpers/testNotebook";
import {assertValidTableDOM} from "./helpers/tableAssertions";

interface ISyNode {
    Spec?: string;
    TableCellRich?: {spec: number, format: string, content: string};
    TextMarkTextContent?: string;
    TextMarkInlineMathContent?: string;
    ID?: string;
    Data?: string;
    Properties?: Record<string, string>;
    TableAligns?: number[];
    Type?: string;
    Children?: ISyNode[];
}

const flattenNodes = (node: ISyNode): ISyNode[] => [
    node,
    ...(node.Children || []).flatMap(flattenNodes),
];

const getNodeText = (node: ISyNode): string =>
    (node.Data || "") + (node.Children || []).map(getNodeText).join("");

const selectCellContents = async (cell: Locator, collapseToEnd = false) => {
    await expect(cell).toBeVisible();
    await cell.evaluate((element, collapse) => {
        const editable = element.closest('[contenteditable="true"]') as HTMLElement | null;
        if (!editable) {
            throw new Error("table editable container is unavailable");
        }
        editable.focus();
        const range = document.createRange();
        range.selectNodeContents(element);
        range.collapse(collapse);
        const selection = getSelection();
        if (!selection) {
            throw new Error("selection is unavailable");
        }
        selection.removeAllRanges();
        selection.addRange(range);
    }, collapseToEnd);
};

const focusAtEnd = async (block: Locator) => {
    const editable = block.locator('[contenteditable="true"]').first();
    await editable.evaluate(element => {
        element.focus();
        const range = document.createRange();
        range.selectNodeContents(element);
        range.collapse(false);
        const selection = getSelection();
        if (!selection) {
            throw new Error("selection is unavailable");
        }
        selection.removeAllRanges();
        selection.addRange(range);
    });
};

const allowClipboard = async (context: BrowserContext, baseURL: string | undefined) => {
    if (!baseURL) {
        throw new Error("playwright.config.ts must define use.baseURL");
    }
    await context.grantPermissions(["clipboard-read", "clipboard-write", "local-network-access"], {
        origin: new URL(baseURL).origin,
    });
};

const requestTransaction = async (page: Page, action: () => Promise<void>) => {
    const response = page.waitForResponse(item =>
        new URL(item.url()).pathname === "/api/transactions", {timeout: 30000});
    await action();
    await response;
};

const requestHistoryAction = async (page: Page, table: Locator, action: "undo" | "redo") => {
    const response = page.waitForResponse(item =>
        new URL(item.url()).pathname === `/api/transactions/${action}`, {timeout: 30000});
    await selectCellContents(table.locator("tbody td").first(), true);
    await page.keyboard.press(action === "undo" ? UNDO_SHORTCUT : REDO_SHORTCUT);
    await response;
};

const chooseTableStructureAction = async (page: Page, cell: Locator,
    action: "insertRowBelow" | "insertColumnRight" | "deleteRow" | "deleteColumn") => {
    await page.keyboard.press("Escape");
    if (await cell.locator(".table__cell-editor").count()) {
        await page.keyboard.press("Escape");
        await expect(cell.locator(".table__cell-editor")).toHaveCount(0);
    }
    const actions = {
        insertRowBelow: {type: "row", label: "insertRowAfter"},
        insertColumnRight: {type: "column", label: "insertColumnRight1"},
        deleteRow: {type: "cell", label: "delete-row"},
        deleteColumn: {type: "cell", label: "delete-column"},
    } as const;
    const {type, label: labelKey} = actions[action];
    if (type === "cell") {
        // 单元格菜单只删除目标行列，不像行列手柄那样扩展到整个合并范围。
        await cell.click();
    }
    const menu = await openTableControlMenu(page, cell, type);
    await expect(menu).toHaveAttribute("data-name", `table-${type}`);
    const label = await page.evaluate(key => window.siyuan.languages[key].replace("${x}", ""), labelKey);
    const item = getMenuItemByLabel(page, menu, label);
    await expect(item).toBeVisible();
    await expect(item).toBeEnabled();
    await requestTransaction(page, () => item.click({position: {x: 12, y: 12}}));
    await expect(menu).toBeHidden();
};

const replaceCellText = async (page: Page, cell: Locator, value: string) => {
    const current = (await cell.textContent())?.replace(/\u200b/g, "").trim() || "";
    await cell.click();
    await expect(cell.locator(".table__cell-editor")).toBeVisible();
    await page.keyboard.press(`${PRIMARY_MODIFIER}+A`);
    await expect.poll(() => page.evaluate(() => getSelection()?.toString() || "")).toBe(current);
    await requestTransaction(page, () => page.keyboard.type(value, {delay: 10}));
    await page.keyboard.press("Escape");
};

const getDOMTableState = async (table: Locator) => ({
    body: await table.locator("tbody tr").evaluateAll(rows => rows.map(row =>
        Array.from(row.querySelectorAll("td")).map(cell => cell.textContent?.replace(/\u200b/g, "").trim() || ""))),
    duplicateIDs: await table.locator("[data-node-id]").evaluateAll(elements => {
        const ids = elements.map(element => element.getAttribute("data-node-id")).filter(Boolean);
        return ids.length - new Set(ids).size;
    }),
    head: await table.locator("thead tr").evaluateAll(rows => rows.map(row =>
        Array.from(row.querySelectorAll("th")).map(cell => cell.textContent?.replace(/\u200b/g, "").trim() || ""))),
});

const getTableRows = (table: ISyNode | undefined) => [
    ...(table?.Children?.find(node => node.Type === "NodeTableHead")?.Children || []),
    ...(table?.Children?.filter(node => node.Type === "NodeTableRow") || []),
];

const getPersistedTableState = async (api: SiyuanAPI, docID: string) => {
    const document = await api.readDocument<ISyNode>(docID);
    const nodes = flattenNodes(document);
    const ids = nodes.flatMap(node => node.ID ? [node.ID] : []);
    const table = nodes.find(node => node.Type === "NodeTable");
    const tableRows = getTableRows(table);
    return {
        aligns: table?.TableAligns?.length || 0,
        columns: tableRows.map(row => row.Children?.filter(node => node.Type === "NodeTableCell").length || 0),
        duplicateIDs: ids.length - new Set(ids).size,
        mismatchedPropertyIDs: nodes.filter(node =>
            node.ID && node.Properties?.id && node.ID !== node.Properties.id).length,
        tableCount: nodes.filter(node => node.Type === "NodeTable").length,
        text: table ? getNodeText(table) : "",
    };
};

const getPersistedMergedCells = async (api: SiyuanAPI, docID: string) => {
    const document = await api.readDocument<ISyNode>(docID);
    const table = flattenNodes(document).find(node => node.Type === "NodeTable");
    return getTableRows(table).flatMap((row, rowIndex) =>
        (row.Children || []).filter(node => node.Type === "NodeTableCell").map((cell, columnIndex) => ({
            colspan: Number(cell.Properties?.colspan || 1),
            column: columnIndex,
            row: rowIndex,
            rowspan: Number(cell.Properties?.rowspan || 1),
        }))).filter(cell => cell.colspan > 1 || cell.rowspan > 1);
};

type TableControlType = "row" | "column" | "cell" | "add-row" | "add-column";

const getVisibleTableControl = (page: Page, type: TableControlType) =>
    page.locator(`.protyle-table-control [data-type="${type}"]:visible`);

const hoverTableControl = async (page: Page, cell: Locator, type: TableControlType) => {
    await expect(cell).toBeVisible();
    if (type === "cell") {
        // #18537 后单元格手柄仅在光标位于单元格内时显示；已显示时直接复用，
        // 避免再次点击单元格清掉已有选区
        const control = getVisibleTableControl(page, "cell");
        if (!await control.isVisible()) {
            await cell.click();
        }
        return;
    }
    await cell.hover();
    const table = cell.locator("xpath=ancestor::table");
    const tableBox = await table.boundingBox();
    const cellBox = await cell.boundingBox();
    expect(tableBox).not.toBeNull();
    expect(cellBox).not.toBeNull();
    // 行/列手柄仅在悬停于第一列/第一行单元格内时出现，并定位在表格边缘上（#18537）
    if (type === "row") {
        await page.mouse.move(tableBox!.x + 1, cellBox!.y + cellBox!.height / 2, {steps: 10});
    } else if (type === "column") {
        await page.mouse.move(cellBox!.x + cellBox!.width / 2, tableBox!.y + 1, {steps: 10});
    } else if (type === "add-row") {
        await page.mouse.move(tableBox!.x + tableBox!.width / 2, tableBox!.y + tableBox!.height + 1, {steps: 10});
    } else {
        await page.mouse.move(tableBox!.x + tableBox!.width + 1, tableBox!.y + tableBox!.height / 2, {steps: 10});
    }
    await expect(getVisibleTableControl(page, type)).toBeVisible();
};

const openTableControlMenu = async (page: Page, cell: Locator, type: TableControlType) => {
    await hoverTableControl(page, cell, type);
    const control = getVisibleTableControl(page, type);
    await expect(control).toHaveCount(1);
    await control.click({button: "right"});
    const menu = page.locator("#commonMenu:not(.fn__none)");
    await expect(menu).toBeVisible();
    return menu;
};

const getMenuItemByLabel = (page: Page, scope: Locator, label: string) =>
    scope.locator(".b3-menu__item", {
        has: page.locator(".b3-menu__label", {hasText: label}),
    }).first();

const mergeTableCells = async (page: Page, startCell: Locator, endCell: Locator) => {
    await dragSelectCells(page, startCell, endCell);
    await endCell.click({button: "right"});
    const menu = page.locator("#commonMenu:not(.fn__none)");
    await expect(menu).toBeVisible();
    const mergeLabel = await page.evaluate(() => window.siyuan.languages.mergeCell);
    await requestTransaction(page, () => getMenuItemByLabel(page, menu, mergeLabel).click());
    await expect(menu).toBeHidden();
};

const clickTableControl = async (page: Page, cell: Locator, type: TableControlType) => {
    await hoverTableControl(page, cell, type);
    const control = getVisibleTableControl(page, type);
    await expect(control).toHaveCount(1);
    const box = await control.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2, {steps: 10});
    await expect(control).toBeVisible();
    await control.click({modifiers: [PRIMARY_MODIFIER]});
};

const copyTableControlSelection = async (page: Page) => page.evaluate(() => {
    const clipboardData = new DataTransfer();
    const event = new ClipboardEvent("copy", {
        bubbles: true,
        cancelable: true,
        clipboardData,
    });
    document.dispatchEvent(event);
    const siyuan = clipboardData.getData("text/siyuan");
    const html = clipboardData.getData("text/html");
    const container = document.createElement("div");
    container.innerHTML = siyuan;
    const table = container.querySelector("table");
    const getRows = (selector: string) => Array.from(table?.querySelectorAll(selector) || []).map(row =>
        Array.from(row.querySelectorAll("th, td"))
            .filter(cell => !cell.classList.contains("fn__none"))
            .map(cell => cell.textContent?.replace(/\u200b/g, "").trim() || ""));
    return {
        body: getRows("tbody tr"),
        columnCount: table?.querySelectorAll(":scope > colgroup > col").length || 0,
        defaultPrevented: event.defaultPrevented,
        hasSiyuanComment: html.startsWith("<!--data-siyuan='"),
        head: getRows("thead tr"),
        nodeType: container.firstElementChild?.getAttribute("data-type") || "",
        plain: clipboardData.getData("text/plain"),
        types: Array.from(clipboardData.types).sort(),
    };
});

const getRichTableState = async (api: SiyuanAPI, docID: string) => {
    const document = await api.readDocument<ISyNode>(docID);
    const tables = flattenNodes(document).filter(node => node.Type === "NodeTable");
    const cells = tables.flatMap(getTableRows).flatMap(row => row.Children || []);
    const richCells = cells.filter(cell => cell.TableCellRich);
    return {
        spec: document.Spec,
        sources: richCells.map(cell => cell.TableCellRich),
        invalidDescendants: richCells.flatMap(cell => flattenNodes(cell).slice(1)).filter(node =>
            node.ID || node.Properties?.id ||
            ["NodeParagraph", "NodeList", "NodeListItem", "NodeHeading", "NodeBlockquote", "NodeCodeBlock", "NodeMathBlock"]
                .includes(node.Type || "")).length,
        projection: richCells.map(cell => flattenNodes(cell).map(node =>
            node.Data || node.TextMarkTextContent || node.TextMarkInlineMathContent || "").join("")),
    };
};

const pasteRichCellMarkdown = async (page: Page, cell: Locator, source: string) => {
    const editable = cell.locator('.table__cell-editor .protyle-wysiwyg [contenteditable="true"]').first();
    await expect(editable).toBeVisible();
    await page.evaluate(text => navigator.clipboard.writeText(text), source);
    await editable.evaluate(element => {
        element.focus();
        const range = document.createRange();
        range.selectNodeContents(element);
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(range);
    });
    await page.keyboard.press(`${PRIMARY_MODIFIER}+V`);
};

const richCellSample = "- **first**\n- second\n\n```go\na | b\nc < d && e\n```\n\n$$\nx^2\n$$";

const fillRichCell = async (page: Page, cell: Locator) => {
    await cell.click();
    await pasteRichCellMarkdown(page, cell, richCellSample);
    await expect(cell.locator('.table__cell-editor [data-type="NodeCodeBlock"]')).toHaveCount(1);
    await expect(cell.locator('.table__cell-editor [data-type="NodeMathBlock"]')).toHaveCount(1);
    // 粘贴末尾的公式会打开源码编辑浮层，先退出公式编辑，再退出单元格编辑。
    const mathSource = page.locator(".protyle-util:not(.fn__none) textarea");
    await expect(mathSource).toBeFocused();
    await expect(mathSource).toHaveValue("x^2");
    await page.keyboard.press("Escape");
    await expect(mathSource).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(cell.locator(".table__cell-editor")).toHaveCount(0);
    await expect(cell.locator(".table__cell-rich .code-block .hljs")).toContainText("c < d && e");
};

const waitForRichCellSource = async (api: SiyuanAPI, docID: string) => {
    await expect.poll(() => getRichTableState(api, docID), {timeout: 30000}).toMatchObject({
        spec: "4", invalidDescendants: 0,
        sources: [{spec: 1, format: "kramdown", content: expect.stringContaining("```go")}],
    });
    return (await getRichTableState(api, docID)).sources[0];
};

test.describe("table cell rich text", () => {
    test.describe.configure({mode: "serial"});

    test("offers supported slash commands without database insertion", async ({createTestDocument, page}) => {
        const {editor} = await createTestDocument("Table Cell Slash E2E",
            "| Header | Next |\n| --- | --- |\n| | |");
        const cells = editor.locator(':scope > [data-type="NodeTable"] tbody td');
        const menu = page.locator(".protyle-hint:not(.fn__none)");
        await cells.first().click();
        await expect.poll(() => cells.first().evaluate(cell =>
            cell.querySelector(".table__cell-editor .protyle-wysiwyg")?.contains(getSelection()?.focusNode || null) || false))
            .toBe(true);
        await page.keyboard.type("/");
        await expect(menu.locator('[data-id="heading1"]')).toBeVisible();
        await expect(menu.locator('[data-id="list"]')).toBeVisible();
        await expect(menu.locator('[data-id^="database"], [data-id="table"], [data-id="widget"]')).toHaveCount(0);
        await menu.locator('[data-id="heading1"]').click();
        await page.keyboard.type("Cell heading");
        await page.keyboard.press("Escape");
        await cells.first().click();
        await expect(cells.first().locator('[data-type="NodeHeading"]')).toContainText("Cell heading");
        await page.keyboard.press("Escape");
        await cells.last().click();
        await expect.poll(() => cells.last().evaluate(cell =>
            cell.querySelector(".table__cell-editor .protyle-wysiwyg")?.contains(getSelection()?.focusNode || null) || false))
            .toBe(true);
        await page.keyboard.type("/database");
        await expect(menu).toHaveCount(0);
        await page.keyboard.press("Enter");
        await expect(editor.locator('[data-type="NodeAttributeView"]')).toHaveCount(0);
        await page.keyboard.press("Escape");
    });

    test("keeps ordinary cell and table dimensions unchanged when entering and leaving editing", async ({
        createTestDocument, page,
    }) => {
        const {editor} = await createTestDocument("Table Cell Size E2E",
            "| Header | Next |\n| --- | --- |\n| 123 | **bold** |\n| | |");
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const cells = table.locator("th, td");
        const measure = () => table.evaluate(element =>
            Array.from(element.querySelectorAll("table, th, td")).map(node => {
                const rect = node.getBoundingClientRect();
                return {width: rect.width, height: rect.height};
            }));
        const original = await measure();
        for (let index = 0; index < await cells.count(); index++) {
            await cells.nth(index).click();
            await expect(cells.nth(index).locator(".table__cell-editor")).toBeVisible();
            expect(await measure()).toEqual(original);
            await page.keyboard.press("Escape");
            await expect(cells.nth(index).locator(".table__cell-editor")).toHaveCount(0);
            expect(await measure()).toEqual(original);
        }
    });

    test("keeps the table stable while typing and deleting in an empty cell", async ({createTestDocument, page}) => {
        const {editor} = await createTestDocument("Table Cell Input Size E2E",
            "| Header | Next |\n| --- | --- |\n| | |");
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const cell = table.locator("tbody td").first();
        const measure = () => table.evaluate(element => {
            const rect = element.getBoundingClientRect();
            return {top: rect.top, left: rect.left, width: rect.width, height: rect.height};
        });
        const size = await measure();
        await cell.click();
        await expect(cell.locator(".table__cell-editor")).toBeVisible();
        for (const key of ["1", "2", "3", "Backspace", "Backspace", "Backspace"]) {
            await page.keyboard.press(key);
            expect(await measure()).toEqual(size);
        }
        const edit = cell.locator('.table__cell-editor .p > [contenteditable="true"]').first();
        await expect.poll(() => edit.evaluate(element => [getComputedStyle(element, "::before").content,
            getComputedStyle(element, "::after").content])).toEqual(["none", "none"]);
        await page.keyboard.press("Escape");
        expect(await measure()).toEqual(size);
    });

    test("edits legacy text without upgrading storage and preserves table navigation", async ({
        createTestDocument, page, siyuanAPI,
    }) => {
        const {docID, editor} = await createTestDocument("Table Default Rich E2E",
            "| Header | Next |\n| --- | --- |\n| \\*\\*literal\\*\\* | **bold** |\n| below | last |");
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const cells = table.locator("tbody td");
        await cells.first().click();
        const fragment = cells.first().locator(".table__cell-editor .protyle-wysiwyg");
        await expect(fragment).toBeVisible();
        await expect.poll(() => getRichTableState(siyuanAPI, docID)).toMatchObject({spec: "2", sources: []});
        await page.keyboard.press("End");
        await page.keyboard.type(" updated");
        await page.keyboard.press("Tab");
        await expect(cells.nth(1).locator(".table__cell-editor")).toBeVisible();
        await expect(cells.nth(1).locator(".table__cell-editor .protyle-wysiwyg [data-type~=\"strong\"]"))
            .toHaveText("bold");
        await page.keyboard.press("Tab");
        await expect(cells.nth(2).locator(".table__cell-editor")).toBeVisible();
        await page.keyboard.press("Tab");
        await expect(cells.nth(3).locator(".table__cell-editor")).toBeVisible();
        await page.keyboard.press("Shift+Tab");
        await expect(cells.nth(2).locator(".table__cell-editor")).toBeVisible();
        await page.keyboard.press("End");
        await page.keyboard.press("Shift+Enter");
        await page.keyboard.type("next line");
        await page.keyboard.press("Escape");
        await expect(cells.nth(2).locator("br")).not.toHaveCount(0);
        await expect.poll(() => getRichTableState(siyuanAPI, docID)).toMatchObject({spec: "2", sources: []});
        await expect(table.locator('[data-sy-table-cell-inline], [data-sy-table-cell-rich]')).toHaveCount(0);
        await expect(cells.first()).toHaveText("**literal** updated");
        await expect(cells.first().locator('[data-type~="strong"]')).toHaveCount(0);
        await expect.poll(async () => {
            const text = (await getPersistedTableState(siyuanAPI, docID)).text;
            return [text.includes("**literal** updated"), text.includes("next line")];
        }, {timeout: 30000}).toEqual([true, true]);
        await page.reload();
        const reloaded = await getDocumentEditor(page, docID);
        await expect(reloaded.locator("tbody td").first()).toHaveText("**literal** updated");
        await expect.poll(() => getRichTableState(siyuanAPI, docID)).toMatchObject({spec: "2", sources: []});
    });

    test("uses the same compact empty editor after clearing rich content and navigating by keyboard", async ({
        createTestDocument, page, siyuanAPI,
    }) => {
        const {docID, editor} = await createTestDocument("Table Empty Editor E2E",
            "| Header | Next |\n| --- | --- |\n| | |");
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const cell = table.locator("tbody td").first();
        const measure = () => table.evaluate(element => {
            const rect = element.querySelector("table")!.getBoundingClientRect();
            return {width: rect.width, height: rect.height};
        });
        const size = await measure();
        await cell.click();
        const fragment = cell.locator(".table__cell-editor .protyle-wysiwyg");
        await expect(fragment).toBeVisible();
        await expect.poll(() => fragment.evaluate(element => element.contains(document.activeElement))).toBe(true);
        await expect(fragment.locator("[placeholder]")).toHaveCount(0);
        await page.keyboard.type("- first");
        await expect(fragment.locator('[data-type="NodeList"]')).toHaveCount(1);
        await page.keyboard.press("Escape");
        await expect(cell).toHaveAttribute("data-sy-table-cell-rich");
        await cell.click();
        await page.keyboard.press(`${PRIMARY_MODIFIER}+A`);
        await page.keyboard.press(`${PRIMARY_MODIFIER}+A`);
        await page.keyboard.press("Backspace");
        await page.keyboard.press("Escape");
        await expect.poll(measure).toEqual(size);
        await expect.poll(() => getRichTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({
            spec: "4", sources: [{spec: 1, format: "kramdown", content: ""}], invalidDescendants: 0,
        });
        await cell.click();
        await expect(fragment).toBeVisible();
        await expect(fragment.locator("[placeholder]")).toHaveCount(0);
        expect(await measure()).toEqual(size);
        await page.keyboard.press("Escape");
        await page.keyboard.press("Tab");
        await expect(table.locator("tbody td").nth(1).locator(".table__cell-editor")).toBeVisible();
        await page.keyboard.press("Escape");
        await page.reload();
        const reloaded = await getDocumentEditor(page, docID);
        await reloaded.locator("tbody td").first().click();
        await expect(reloaded.locator(".table__cell-editor .protyle-wysiwyg [placeholder]")).toHaveCount(0);
    });

    test("Enter creates and persists a paragraph inside the current ordinary cell", async ({
        createTestDocument, page, siyuanAPI,
    }) => {
        const {docID, editor} = await createTestDocument("Table Cell Enter Paragraph E2E",
            "| Header | Next |\n| --- | --- |\n| first | right guard |\n| below guard | last guard |");
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const cell = table.locator("tbody td").first();
        await cell.click();
        const fragment = cell.locator(".table__cell-editor .protyle-wysiwyg");
        await expect(fragment).toBeVisible();
        await focusAtEnd(fragment);
        await page.keyboard.press("Enter");
        await expect(fragment.locator(':scope > [data-type="NodeParagraph"]')).toHaveCount(2);
        await expect(table.locator(".table__cell-editor")).toHaveCount(1);
        await page.keyboard.type("second");
        await expect(fragment.locator(':scope > [data-type="NodeParagraph"]')).toHaveText(["first", "second"]);
        await page.keyboard.press("Escape");
        await expect(fragment).toHaveCount(0);
        await expect(table.locator("tbody tr")).toHaveCount(2);
        await expect(table.locator("tbody td").nth(1)).toHaveText("right guard");
        await expect(table.locator("tbody td").nth(2)).toHaveText("below guard");
        await expect(table.locator("tbody td").nth(3)).toHaveText("last guard");
        await assertValidTableDOM(table);
        const expected = {
            spec: "4", invalidDescendants: 0,
            sources: [{spec: 1, format: "kramdown", content: "first\n\nsecond"}],
        };
        await expect.poll(() => getRichTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject(expected);
        await expect.poll(() => getPersistedTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({
            columns: [2, 2, 2], duplicateIDs: 0, mismatchedPropertyIDs: 0, tableCount: 1,
        });
        await page.reload();
        const reloaded = (await getDocumentEditor(page, docID)).locator(':scope > [data-type="NodeTable"]');
        await assertValidTableDOM(reloaded);
        await reloaded.locator("tbody td").first().click();
        await expect(reloaded.locator("tbody td").first()
            .locator('.table__cell-editor .protyle-wysiwyg > [data-type="NodeParagraph"]')).toHaveText(["first", "second"]);
        await page.keyboard.press("Escape");
        expect(await getRichTableState(siyuanAPI, docID)).toMatchObject(expected);
    });

    test("creates and indents a list by typing in an ordinary empty cell", async ({
        createTestDocument, page, siyuanAPI,
    }) => {
        const {docID, editor} = await createTestDocument("Table Default List E2E",
            "| Header | Next |\n| --- | --- |\n| | ordinary |");
        const cell = editor.locator("tbody td").first();
        await cell.click();
        const fragment = cell.locator(".table__cell-editor .protyle-wysiwyg");
        await expect(fragment).toBeVisible();
        await page.keyboard.type("- first");
        await expect(fragment.locator('[data-type="NodeList"]')).toHaveCount(1);
        await page.keyboard.press("Enter");
        await page.keyboard.type("second");
        await page.keyboard.press("Tab");
        await expect(fragment.locator('[data-type="NodeList"]')).toHaveCount(2);
        await expect(fragment.locator('[data-type="NodeList"] [data-type="NodeList"]')).toHaveText("second");
        await page.keyboard.press("Escape");
        await expect(cell).toHaveAttribute("data-sy-table-cell-rich");
        const saved = [JSON.parse(Buffer.from((await cell.getAttribute("data-sy-table-cell-rich"))!,
            "base64url").toString("utf8")) as NonNullable<ISyNode["TableCellRich"]>];
        expect(saved).toEqual([{spec: 1, format: "kramdown", content: expect.stringMatching(/^- first\n\n?[ \t]+- second$/)}]);
        // 缩进前的列表也包含 second，必须等持久化内容与编辑器提交的完整结构一致后再重载。
        await expect.poll(() => getRichTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({
            spec: "4", invalidDescendants: 0,
            sources: saved,
        });
        await page.reload();
        const reloaded = await getDocumentEditor(page, docID);
        await reloaded.locator("tbody td").first().click();
        await expect(reloaded.locator('.table__cell-editor [data-type="NodeList"]')).toHaveCount(2);
        await expect(reloaded.locator('.table__cell-editor [data-type="NodeList"] [data-type="NodeList"]'))
            .toHaveText("second");
        await page.keyboard.press("Escape");
        expect((await getRichTableState(siyuanAPI, docID)).sources).toEqual(saved);
    });

    test("keeps paragraph, list, heading, quote, and code layout consistent when leaving the editor", async ({
        createTestDocument, page, context, baseURL,
    }) => {
        await allowClipboard(context, baseURL);
        const {editor} = await createTestDocument("Table Rich Layout E2E",
            "| First | Second | Rich |\n| --- | --- | --- |\n| untouched | ordinary | text |");
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const cell = table.locator("tbody td").last();
        await cell.click();
        await pasteRichCellMarkdown(page, cell,
            "first paragraph\n\nsecond paragraph\n\n- first\n  - second\n    - third\n\n# Heading\n\n> quoted text\n\n```go\na | b\nc < d && e\n```");
        const fragment = cell.locator(".table__cell-editor .protyle-wysiwyg");
        await expect(fragment.locator('.code-block .hljs[data-render="true"]')).toBeVisible();
        const measureLayout = (root: Locator) => root.evaluate(element => {
            const origin = element.getBoundingClientRect();
            return Array.from(element.querySelectorAll<HTMLElement>('[data-type^="Node"]')).map(node => {
                const rect = node.getBoundingClientRect();
                const style = getComputedStyle(node);
                return {
                    type: node.dataset.type,
                    left: Math.round(rect.left - origin.left),
                    top: Math.round(rect.top - origin.top),
                    width: Math.round(rect.width),
                    height: Math.round(rect.height),
                    fontSize: style.fontSize,
                    lineHeight: style.lineHeight,
                };
            });
        });
        const editingLayout = await measureLayout(fragment);
        const lineNumbers = await fragment.locator(".protyle-linenumber__rows > span").count();
        await page.keyboard.press("Escape");
        const preview = cell.locator(".table__cell-rich");
        await expect(preview.locator('.code-block .hljs[data-render="true"]')).toBeVisible();
        await expect.poll(() => measureLayout(preview)).toEqual(editingLayout);
        await expect(preview.locator(".protyle-linenumber__rows > span")).toHaveCount(lineNumbers);
        await expect(preview.locator('[data-node-id], [contenteditable="true"]')).toHaveCount(0);
        const tableID = await table.getAttribute("data-node-id");
        const gutter = page.locator(`.protyle-gutters button[data-node-id="${tableID}"]`);
        for (const target of [preview.locator(".li").first(), preview.locator(".li .p").last(),
            preview.locator(".code-block")]) {
            await target.hover();
            await expect(gutter).toBeVisible();
            const gutterRect = await gutter.boundingBox();
            const tableRect = await table.boundingBox();
            expect(gutterRect!.x + gutterRect!.width / 2).toBeLessThan(tableRect!.x);
        }
        await cell.click();
        await expect(fragment.locator('.code-block .hljs[data-render="true"]')).toBeVisible();
        await expect.poll(() => measureLayout(fragment)).toEqual(editingLayout);
    });

    test("keeps legacy cells literal and persists in-cell list editing without child block identities", async ({
        createTestDocument, page, siyuanAPI,
    }) => {
        const {docID, editor} = await createTestDocument("Table Rich List E2E",
            "| Header | Next |\n| --- | --- |\n| \\*\\*literal\\*\\* | untouched |");
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const cell = table.locator("tbody td").first();
        await expect(cell).toHaveText("**literal**");
        await expect.poll(() => getRichTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({
            spec: "2", sources: [], invalidDescendants: 0,
        });

        await cell.click();
        const fragment = cell.locator(".table__cell-editor .protyle-wysiwyg");
        await expect(fragment).toBeVisible();
        await expect(fragment).toHaveCSS("box-shadow", "none");
        const tableID = await table.getAttribute("data-node-id");
        const gutter = page.locator(`.protyle-gutters button[data-node-id="${tableID}"]`);
        await expect(gutter).toBeVisible();
        await table.locator("tbody td").nth(1).hover();
        await expect(gutter).toBeVisible();
        await fragment.locator('[contenteditable="true"]').first().hover();
        await expect(gutter).toBeVisible();
        await expect(fragment.locator(".protyle-gutters button[data-node-id]")).toHaveCount(0);
        await expect(gutter.locator("..").locator('button[data-node-id]:not([data-type="fold"])'))
            .toHaveAttribute("data-node-id", tableID!);
        await expect(fragment.locator('[contenteditable="true"]').first()).toHaveText("**literal**");
        await expect(fragment.locator('[data-type~="strong"]')).toHaveCount(0);
        await fragment.locator('[contenteditable="true"]').first().click();
        await page.keyboard.press(`${PRIMARY_MODIFIER}+A`);
        await page.keyboard.press(`${PRIMARY_MODIFIER}+A`);
        await page.keyboard.press("Backspace");
        await expect(fragment.locator('[contenteditable="true"]').first()).toHaveText("");
        await page.keyboard.type("- first");
        // 输入后的列表转换异步执行，确认首项已生成后再创建下一项。
        await expect(fragment.locator('[data-type="NodeListItem"]')).toHaveCount(1);
        await expect(fragment.locator('[data-type="NodeListItem"]')).toHaveText("first");
        await page.keyboard.press("Enter");
        await expect(fragment.locator('[data-type="NodeListItem"]')).toHaveCount(2);
        await page.keyboard.type("second");
        await expect(fragment.locator('[data-type="NodeListItem"]')).toHaveCount(2);
        await page.keyboard.press("Tab");
        await expect(fragment.locator('[data-type="NodeList"]')).toHaveCount(2);
        await page.keyboard.press("Shift+Tab");
        await expect(fragment.locator('[data-type="NodeList"]')).toHaveCount(1);
        await page.keyboard.press("Escape");
        await expect(fragment).toHaveCount(0);
        await expect(table.locator("tbody tr")).toHaveCount(1);
        await expect(cell.locator(".table__cell-rich .li")).toHaveCount(2);
        await cell.click();
        await expect(fragment).toBeVisible();
        await expect(fragment.locator('[data-type="NodeListItem"]')).toHaveCount(2);
        await page.keyboard.press("Escape");
        await expect(fragment).toHaveCount(0);

        await expect.poll(() => getRichTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({
            spec: "4", invalidDescendants: 0,
            sources: [{spec: 1, format: "kramdown", content: expect.stringContaining("- second")}],
            projection: [expect.stringContaining("first")],
        });
        await page.keyboard.press("Tab");
        await expect.poll(() => page.evaluate(() => {
            const node = getSelection()?.focusNode;
            const element = node instanceof Element ? node : node?.parentElement;
            return element?.closest("td")?.cellIndex;
        })).toBe(1);
        const beforeReload = await getRichTableState(siyuanAPI, docID);
        await page.reload();
        const reloaded = await getDocumentEditor(page, docID);
        await expect(reloaded.locator(".table__cell-rich .li")).toHaveCount(2);
        await expect(reloaded.locator("td[data-sy-table-cell-rich] [data-node-id]")).toHaveCount(0);
        expect(await getRichTableState(siyuanAPI, docID)).toEqual(beforeReload);
    });

    test("copies rich cells into an ordinary table and preserves them through undo, redo, and reload", async ({
        baseURL, context, createTestDocument, page, siyuanAPI,
    }) => {
        await allowClipboard(context, baseURL);
        const {docID, editor} = await createTestDocument("Table Rich Clipboard E2E",
            "| Header | Next |\n| --- | --- |\n| seed | ordinary |\n\nSeparator\n\n" +
            "| Target | Next |\n| --- | --- |\n| target | end |");
        const tables = editor.locator(':scope > [data-type="NodeTable"]');
        const table = tables.first();
        const cell = table.locator("tbody tr").first().locator("td").first();
        await fillRichCell(page, cell);
        const original = await waitForRichCellSource(siyuanAPI, docID);
        const second = table.locator("tbody tr").first().locator("td").nth(1);
        await dragSelectCells(page, cell, second);
        const copied = await copyTableControlSelection(page);
        expect(copied.hasSiyuanComment).toBe(true);
        expect(copied.types).toContain("text/siyuan");
        await page.keyboard.press(`${PRIMARY_MODIFIER}+C`);
        await page.keyboard.press("Escape");
        const destination = tables.nth(1);
        const target = destination.locator("tbody td").first();
        await target.click();
        await expect(target.locator(".table__cell-editor")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(target.locator(".table__cell-editor")).toHaveCount(0);
        await selectCellContents(target, true);
        await requestTransaction(page, () => page.keyboard.press(`${PRIMARY_MODIFIER}+V`));
        await expect.poll(() => getRichTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({
            sources: [original, original], invalidDescendants: 0,
        });
        await expect(target.locator(".table__cell-rich .li")).toHaveCount(2);
        await requestHistoryAction(page, destination, "undo");
        await expect(target).toHaveText("target");
        await expect.poll(() => getRichTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({sources: [original]});
        await requestHistoryAction(page, destination, "redo");
        await expect.poll(() => getRichTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({sources: [original, original]});
        await page.reload();
        const reloaded = await getDocumentEditor(page, docID);
        await expect(reloaded.locator("td[data-sy-table-cell-rich]")).toHaveCount(2);
        expect((await getRichTableState(siyuanAPI, docID)).sources).toEqual([original, original]);
    });

    test("merges rich and ordinary cells without losing source and restores the merge with undo", async ({
        baseURL, context, createTestDocument, page, siyuanAPI,
    }) => {
        await allowClipboard(context, baseURL);
        const {docID, editor} = await createTestDocument("Table Rich Merge E2E",
            "| Header | Next |\n| --- | --- |\n| seed | ordinary |");
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const cell = table.locator("tbody td").first();
        const second = table.locator("tbody td").nth(1);
        await fillRichCell(page, cell);
        const original = await waitForRichCellSource(siyuanAPI, docID);
        await mergeTableCells(page, cell, second);
        await expect(cell).toHaveAttribute("colspan", "2");
        await expect.poll(() => getRichTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({
            sources: [expect.objectContaining({content: expect.stringContaining("ordinary")})], invalidDescendants: 0,
        });
        await expect(cell.locator(".table__cell-rich .code-block .hljs")).toContainText("c < d && e");
        await requestHistoryAction(page, table, "undo");
        await expect(cell).not.toHaveAttribute("colspan", "2");
        await expect.poll(() => getRichTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({
            sources: [original], invalidDescendants: 0,
        });
        await page.reload();
        const reloaded = await getDocumentEditor(page, docID);
        await expect(reloaded.locator("tbody td").nth(1)).toHaveText("ordinary");
        expect((await getRichTableState(siyuanAPI, docID)).sources).toEqual([original]);
    });

    test("retains the rich source after removing block content and has no conversion menu", async ({
        baseURL, context, createTestDocument, page, siyuanAPI,
    }) => {
        await allowClipboard(context, baseURL);
        const {docID, editor} = await createTestDocument("Table Rich Inline E2E",
            "| Header | Next |\n| --- | --- |\n| seed | ordinary |");
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const cell = table.locator("tbody td").first();
        await fillRichCell(page, cell);
        await waitForRichCellSource(siyuanAPI, docID);
        await cell.click();
        const fragment = cell.locator(".table__cell-editor .protyle-wysiwyg");
        await fragment.locator('[contenteditable="true"]').first().click();
        await page.keyboard.press(`${PRIMARY_MODIFIER}+A`);
        await page.keyboard.press(`${PRIMARY_MODIFIER}+A`);
        await page.keyboard.press("Backspace");
        await page.keyboard.type("plain content");
        await page.keyboard.press("Escape");
        await expect(cell).toHaveAttribute("data-sy-table-cell-rich");
        await expect(cell).toContainText("plain content");
        await expect(cell.locator('[data-type="NodeList"], [data-type="NodeCodeBlock"], [data-type="NodeMathBlock"]')).toHaveCount(0);
        await expect.poll(() => getRichTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({
            spec: "4", sources: [expect.objectContaining({content: expect.stringContaining("plain content")})], invalidDescendants: 0,
        });
        await cell.click({button: "right"});
        const menu = page.locator("#commonMenu:not(.fn__none)");
        await expect(menu).toBeVisible();
        await expect(menu.locator('[data-id="tableCellRichEdit"], [data-id="tableCellRichDisable"]')).toHaveCount(0);
        await page.keyboard.press("Escape");
        const saved = await getRichTableState(siyuanAPI, docID);
        await page.reload();
        const reloaded = await getDocumentEditor(page, docID);
        await expect(reloaded.locator("td[data-sy-table-cell-rich]")).toHaveCount(1);
        expect((await getRichTableState(siyuanAPI, docID)).sources).toEqual(saved.sources);
    });

    test("clears rich cells without changing their mode and restores their source with undo", async ({
        baseURL, context, createTestDocument, page, siyuanAPI,
    }) => {
        await allowClipboard(context, baseURL);
        const {docID, editor} = await createTestDocument("Table Rich Clear E2E",
            "| Header | Next |\n| --- | --- |\n| seed | ordinary |");
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const cell = table.locator("tbody td").first();
        const second = table.locator("tbody td").nth(1);
        await fillRichCell(page, cell);
        const original = await waitForRichCellSource(siyuanAPI, docID);
        await dragSelectCells(page, cell, second);
        await second.click({button: "right"});
        const menu = page.locator("#commonMenu:not(.fn__none)");
        await expect(menu).toBeVisible();
        const clearLabel = await page.evaluate(() => window.siyuan.languages.clear);
        await requestTransaction(page, () => getMenuItemByLabel(page, menu, clearLabel).click());
        await expect.poll(() => getRichTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({
            spec: "4", sources: [{spec: 1, format: "kramdown", content: ""}], invalidDescendants: 0,
        });
        await expect(cell.locator(".table__cell-rich")).toBeEmpty();
        await requestHistoryAction(page, table, "undo");
        await expect.poll(() => getRichTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({sources: [original]});
        await page.reload();
        const reloaded = await getDocumentEditor(page, docID);
        await expect(reloaded.locator(".table__cell-rich .code-block .hljs")).toContainText("c < d && e");
    });

    test("exports rich formatting to HTML and preserves code structure in Markdown", async ({
        baseURL, context, createTestDocument, page, siyuanAPI,
    }) => {
        await allowClipboard(context, baseURL);
        const {docID, editor} = await createTestDocument("Table Rich Export E2E",
            "| Header | Next |\n| --- | --- |\n| seed | ordinary |");
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const cell = table.locator("tbody td").first();
        await fillRichCell(page, cell);
        const original = await waitForRichCellSource(siyuanAPI, docID);
        const markdown = await siyuanAPI.post<{content: string}>("/api/export/exportMdContent", {id: docID});
        expect(markdown.content).toContain("first");
        expect(markdown.content.match(/<pre><code\b[^>]*>[\s\S]*?<\/code><\/pre>/g)).toEqual([
            '<pre><code class="language-go">a &#124; b&#10;c &lt; d &amp;&amp; e&#10;</code></pre>',
        ]);
        expect(markdown.content).not.toContain("data-sy-table-cell-rich");
        expect(markdown.content).not.toContain("table-cell-rich=");
        expect(markdown.content).not.toContain("```go");
        const html = await siyuanAPI.post<{content: string}>("/api/export/exportHTML", {
            id: docID, keepFold: false, merge: false, pdf: false, savePath: "",
        });
        expect(html.content).toContain('data-type="NodeList"');
        expect(html.content).toContain('data-type="NodeCodeBlock"');
        expect(html.content).toContain('data-subtype="math"');
        expect((await getRichTableState(siyuanAPI, docID)).sources).toEqual([original]);
    });
});

test.describe("table editing", () => {
    // 系统剪贴板由同一台测试机共享，这组用例需要串行执行，避免后续复制粘贴测试与其他表格操作交叉。
    test.describe.configure({mode: "serial"});

    test("edits a table, appends a row with Tab, and restores it after reload", async ({
        createTestDocument,
        page,
        siyuanAPI,
    }) => {
        const {docID, editor} = await createTestDocument(
            "Table Editing E2E",
            [
                "| Item | Quantity |",
                "| --- | ---: |",
                "| Alpha | 1 |",
                "| Beta | 2 |",
            ].join("\n"),
        );
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        await expect(table).toHaveCount(1);
        await expect.poll(() => getDOMTableState(table)).toEqual({
            body: [["Alpha", "1"], ["Beta", "2"]],
            duplicateIDs: 0,
            head: [["Item", "Quantity"]],
        });

        const firstCell = table.locator("tbody tr").first().locator("td").first();
        await replaceCellText(page, firstCell, "G");
        await expect(firstCell).toHaveText("G");

        const undoResponse = page.waitForResponse(response =>
            new URL(response.url()).pathname === "/api/transactions/undo", {timeout: 30000});
        await page.keyboard.press(UNDO_SHORTCUT);
        await undoResponse;
        const restoredFirstCell = table.locator("tbody tr").first().locator("td").first();
        await expect(restoredFirstCell.locator(".table__cell-editor .p > [contenteditable=\"true\"]"))
            .toHaveText("Alpha");
        await page.keyboard.press("Escape");
        await expect(restoredFirstCell.locator(".table__cell-editor")).toHaveCount(0);
        await expect(restoredFirstCell).toHaveText("Alpha");

        await selectCellContents(restoredFirstCell, true);
        const redoResponse = page.waitForResponse(response =>
            new URL(response.url()).pathname === "/api/transactions/redo", {timeout: 30000});
        await page.keyboard.press(REDO_SHORTCUT);
        await redoResponse;
        await expect(restoredFirstCell.locator(".table__cell-editor .p > [contenteditable=\"true\"]"))
            .toHaveText("G");
        await page.keyboard.press("Escape");
        await expect(restoredFirstCell.locator(".table__cell-editor")).toHaveCount(0);
        await expect(table.locator("tbody tr").first().locator("td").first()).toHaveText("G");

        const lastCell = table.locator("tbody tr").last().locator("td").last();
        await selectCellContents(lastCell, true);
        await requestTransaction(page, () => page.keyboard.press("Tab"));
        await expect(table.locator("tbody tr")).toHaveCount(3);

        const newRow = table.locator("tbody tr").last();
        const newItemCell = newRow.locator("td").first();
        await expect(newItemCell.locator(".table__cell-editor")).toBeVisible();
        await requestTransaction(page, () => page.keyboard.type("Delta", {delay: 10}));
        const newQuantityCell = newRow.locator("td").last();
        await page.keyboard.press("Tab");
        await expect(newQuantityCell.locator(".table__cell-editor")).toBeVisible();
        await requestTransaction(page, () => page.keyboard.type("3", {delay: 10}));
        await page.keyboard.press("Escape");

        await expect.poll(() => getDOMTableState(table), {timeout: 30000}).toEqual({
            body: [["G", "1"], ["Beta", "2"], ["Delta", "3"]],
            duplicateIDs: 0,
            head: [["Item", "Quantity"]],
        });
        await expect.poll(() => getPersistedTableState(siyuanAPI, docID), {timeout: 30000}).toEqual({
            aligns: 2,
            columns: [2, 2, 2, 2],
            duplicateIDs: 0,
            mismatchedPropertyIDs: 0,
            tableCount: 1,
            text: expect.stringMatching(/Item.*Quantity.*G.*1.*Beta.*2.*Delta.*3/s),
        });

        await page.reload();
        const reloadedEditor = await getDocumentEditor(page, docID);
        const reloadedTable = reloadedEditor.locator(':scope > [data-type="NodeTable"]');
        await expect.poll(() => getDOMTableState(reloadedTable), {timeout: 30000}).toEqual({
            body: [["G", "1"], ["Beta", "2"], ["Delta", "3"]],
            duplicateIDs: 0,
            head: [["Item", "Quantity"]],
        });
    });

    test("keeps the table block gutter accessible beside the row control", async ({
        createTestDocument,
        page,
    }) => {
        const {editor} = await createTestDocument(
            "Table Block Gutter E2E",
            [
                "| Item | Quantity |",
                "| --- | ---: |",
                "| Alpha | 1 |",
            ].join("\n"),
        );
        const tableBlock = editor.locator(':scope > [data-type="NodeTable"]');
        const tableID = await tableBlock.getAttribute("data-node-id");
        expect(tableID).toBeTruthy();
        const firstCell = tableBlock.locator("thead th").first();
        const rowControl = getVisibleTableControl(page, "row");
        const gutter = page.locator(`.protyle-gutters button[data-node-id="${tableID}"]`);
        await expect(async () => {
            await firstCell.hover();
            await expect(gutter).toBeVisible({timeout: 2000});
            await hoverTableControl(page, firstCell, "row");
            await expect(rowControl).toBeVisible({timeout: 2000});
            await expect(gutter).toBeVisible({timeout: 2000});
        }).toPass({timeout: 30000});
        const rowControlBox = await rowControl.boundingBox();
        const gutterBox = await gutter.boundingBox();
        expect(rowControlBox).not.toBeNull();
        expect(gutterBox).not.toBeNull();
        // 行手柄以表格左边缘为中心且带透明内边距，表格撑满内容宽度时其盒边界
        // 可能与块手柄相邻甚至微叠，这里只要求块手柄的可点击中心不被行手柄覆盖
        expect(gutterBox!.x + gutterBox!.width / 2).toBeLessThan(rowControlBox!.x);

        await page.mouse.click(gutterBox!.x + gutterBox!.width / 2, gutterBox!.y + gutterBox!.height / 2);
        await expect(page.locator("#commonMenu:not(.fn__none)")).toBeVisible();
        await expect(page.locator(".protyle-table-control__selection:visible")).toHaveCount(0);
    });

    test("supports dragging rows and columns from the table edge handles", async ({
        createTestDocument,
        page,
    }) => {
        const {editor} = await createTestDocument(
            "Table External Control Drag E2E",
            [
                "| Item | Quantity |",
                "| --- | ---: |",
                "| Alpha | 1 |",
                "| Beta | 2 |",
            ].join("\n"),
        );
        const table = editor.locator(':scope > [data-type="NodeTable"] table');
        const bodyCell = table.locator("tbody td").first();
        const tableBox = await table.boundingBox();
        const bodyCellBox = await bodyCell.boundingBox();
        expect(tableBox).not.toBeNull();
        expect(bodyCellBox).not.toBeNull();

        // 行手柄仅在悬停于第一列单元格内时出现，并定位在表格左边缘上
        await page.mouse.move(bodyCellBox!.x + bodyCellBox!.width / 2, bodyCellBox!.y + bodyCellBox!.height / 2);
        await page.mouse.move(tableBox!.x + 1, bodyCellBox!.y + bodyCellBox!.height / 2, {steps: 10});
        const rowControl = getVisibleTableControl(page, "row");
        await expect(rowControl).toBeVisible();
        const rowControlBox = await rowControl.boundingBox();
        const secondRowBox = await table.locator("tbody tr").nth(1).boundingBox();
        expect(rowControlBox).not.toBeNull();
        expect(secondRowBox).not.toBeNull();
        await requestTransaction(page, async () => {
            await page.mouse.move(rowControlBox!.x + rowControlBox!.width / 2,
                rowControlBox!.y + rowControlBox!.height / 2);
            await page.mouse.down();
            await page.mouse.move(tableBox!.x + 20, secondRowBox!.y + secondRowBox!.height - 2, {steps: 10});
            await page.mouse.up();
        });
        await expect(table.locator("tbody tr td:first-child")).toHaveText(["Beta", "Alpha"]);

        await page.mouse.move(0, 0);
        const updatedTableBox = await table.boundingBox();
        const updatedHeaderCellBox = await table.locator("thead th").first().boundingBox();
        expect(updatedTableBox).not.toBeNull();
        expect(updatedHeaderCellBox).not.toBeNull();
        // 列手柄仅在悬停于第一行单元格内时出现，并定位在表格上边缘上
        await page.mouse.move(updatedHeaderCellBox!.x + updatedHeaderCellBox!.width / 2,
            updatedHeaderCellBox!.y + updatedHeaderCellBox!.height / 2);
        await page.mouse.move(updatedHeaderCellBox!.x + updatedHeaderCellBox!.width / 2,
            updatedTableBox!.y + 1, {steps: 10});
        const columnControl = getVisibleTableControl(page, "column");
        await expect(columnControl).toBeVisible();
        const columnControlBox = await columnControl.boundingBox();
        const secondHeaderCellBox = await table.locator("thead th").nth(1).boundingBox();
        expect(columnControlBox).not.toBeNull();
        expect(secondHeaderCellBox).not.toBeNull();
        await requestTransaction(page, async () => {
            await page.mouse.move(columnControlBox!.x + columnControlBox!.width / 2,
                columnControlBox!.y + columnControlBox!.height / 2);
            await page.mouse.down();
            await page.mouse.move(secondHeaderCellBox!.x + secondHeaderCellBox!.width - 2,
                updatedTableBox!.y + 20, {steps: 10});
            await page.mouse.up();
        });
        await expect(table.locator("thead th")).toHaveText(["Quantity", "Item"]);
    });

    test("keeps equal table add controls at the edges without blocking editor scrolling", async ({
        createTestDocument,
        page,
    }) => {
        const trailingContent = Array.from({length: 80}, (_, index) => `Trailing paragraph ${index + 1}`).join("\n\n");
        const {editor} = await createTestDocument(
            "Table Compact Control Scroll E2E",
            [
                "| Item | Quantity |",
                "| --- | ---: |",
                "| Alpha | 1 |",
                "",
                trailingContent,
            ].join("\n"),
        );
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const bodyCell = table.locator("tbody td").first();
        const headerCell = table.locator("thead th").first();
        await hoverTableControl(page, bodyCell, "row");
        const rowControl = getVisibleTableControl(page, "row");
        const rowControlBox = await rowControl.boundingBox();
        const bodyCellBox = await bodyCell.boundingBox();
        expect(rowControlBox).not.toBeNull();
        expect(bodyCellBox).not.toBeNull();
        expect(rowControlBox!.width).toBeCloseTo(16, 0);
        expect(rowControlBox!.height).toBeCloseTo(bodyCellBox!.height, 0);

        await hoverTableControl(page, headerCell, "column");
        const columnControl = getVisibleTableControl(page, "column");
        const columnControlBox = await columnControl.boundingBox();
        const headerCellBox = await headerCell.boundingBox();
        expect(columnControlBox).not.toBeNull();
        expect(headerCellBox).not.toBeNull();
        expect(columnControlBox!.width).toBeCloseTo(headerCellBox!.width, 0);
        expect(columnControlBox!.height).toBeCloseTo(16, 0);

        await hoverTableControl(page, bodyCell, "add-row");
        const addRowControl = getVisibleTableControl(page, "add-row");
        const addRowControlBox = await addRowControl.boundingBox();
        expect(addRowControlBox).not.toBeNull();
        const {visibleTable, rowEdge, columnEdge, nextBlockTop} = await table.locator("table").evaluate(element => {
            const tableBounds = element.getBoundingClientRect();
            const scrollerBounds = element.parentElement!.getBoundingClientRect();
            const editorBounds = element.closest(".protyle-content")!.getBoundingClientRect();
            const visible = {
                left: Math.max(tableBounds.left, scrollerBounds.left, editorBounds.left),
                top: Math.max(tableBounds.top, scrollerBounds.top, editorBounds.top),
                right: Math.min(tableBounds.right, scrollerBounds.right, editorBounds.right),
                bottom: Math.min(tableBounds.bottom, scrollerBounds.bottom, editorBounds.bottom),
            };
            return {
                visibleTable: visible,
                rowEdge: Math.max(tableBounds.bottom, scrollerBounds.bottom),
                columnEdge: Math.min(visible.right, element.querySelector(":scope > thead")!.getBoundingClientRect().right),
                nextBlockTop: element.closest('[data-type="NodeTable"]')!.nextElementSibling!.getBoundingClientRect().top,
            };
        });
        const addControlThickness = 16;
        const addControlGap = 2;
        const halfThickness = addControlThickness / 2;
        // 浮动条的中心定位取整，元素边缘仍可能落在半个像素上。
        expect(addRowControlBox!.x + addRowControlBox!.width / 2)
            .toBeCloseTo(Math.round((visibleTable.left + visibleTable.right) / 2), 1);
        expect(addRowControlBox!.width).toBeCloseTo(visibleTable.right - visibleTable.left, 0);
        expect(addRowControlBox!.height).toBeCloseTo(addControlThickness, 0);
        expect(nextBlockTop - rowEdge).toBeLessThan(addControlThickness + addControlGap);
        expect(addRowControlBox!.y + addRowControlBox!.height).toBeCloseTo(Math.floor(nextBlockTop), 1);
        expect(Math.min(addRowControlBox!.y + addRowControlBox!.height, visibleTable.bottom)
            - Math.max(addRowControlBox!.y, visibleTable.top)).toBeGreaterThan(0);

        // 与表格重叠时，悬停底色也必须挡住下面的表格边框。
        await addRowControl.hover();
        await expect(addRowControl).toHaveCSS("background-image", /linear-gradient\(/);
        await expect.poll(() => addRowControl.evaluate(button => {
            const ctx = document.createElement("canvas").getContext("2d")!;
            ctx.fillStyle = getComputedStyle(button).backgroundColor;
            ctx.fillRect(0, 0, 1, 1);
            return ctx.getImageData(0, 0, 1, 1).data[3];
        })).toBe(255);

        await hoverTableControl(page, bodyCell, "add-column");
        const addColumnControl = getVisibleTableControl(page, "add-column");
        const addColumnControlBox = await addColumnControl.boundingBox();
        expect(addColumnControlBox).not.toBeNull();
        expect(addColumnControlBox!.x + halfThickness)
            .toBeCloseTo(Math.round(columnEdge + addControlGap + halfThickness), 1);
        expect(addColumnControlBox!.y + addColumnControlBox!.height / 2)
            .toBeCloseTo(Math.round((visibleTable.top + visibleTable.bottom) / 2), 1);
        expect(addColumnControlBox!.width).toBeCloseTo(addRowControlBox!.height, 0);
        expect(addColumnControlBox!.height).toBeCloseTo(visibleTable.bottom - visibleTable.top, 0);

        // 触发显示手柄的表格边缘与手柄之间有间隙，滚轮必须实际命中手柄。
        await addColumnControl.hover();
        await expect(addColumnControl).toHaveCSS("background-image", "none");
        const content = editor.locator(
            "xpath=ancestor::*[contains(concat(' ', normalize-space(@class), ' '), ' protyle-content ')][1]",
        );
        const scrollState = await content.evaluate(element => ({
            clientHeight: element.clientHeight,
            scrollHeight: element.scrollHeight,
            scrollTop: element.scrollTop,
        }));
        expect(scrollState.scrollHeight - scrollState.clientHeight).toBeGreaterThan(scrollState.scrollTop);
        await page.mouse.wheel(0, 240);
        await expect.poll(() => content.evaluate(element => element.scrollTop))
            .toBeGreaterThan(scrollState.scrollTop);
    });

    test("keeps the first line below the table editable when add-row is visible", async ({
        createTestDocument,
        page,
    }) => {
        const text = "TEST PARAGRAPH FIRST LINE: ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        const {editor} = await createTestDocument("Table Add Row Paragraph Hit E2E", [
            "| Heading One | Heading Two |",
            "| --- | ---: |",
            "| Alpha 0 | Beta 0 |",
            "| Alpha 1 | Beta 1 |",
            "",
            text,
        ].join("\n"));
        const table = editor.locator(':scope > [data-type="NodeTable"] table');
        const bodyRows = table.locator("tbody tr");
        const paragraph = editor.locator(':scope > [data-type="NodeParagraph"]');
        await expect(paragraph).toHaveCount(1);
        await expect(bodyRows).toHaveCount(2);
        const editable = paragraph.locator('[contenteditable="true"]');
        await expect(editable).toHaveText(text);
        await hoverTableControl(page, bodyRows.first().locator("td").first(), "add-row");
        const hitPoint = await editable.evaluate(element => {
            const textNode = element.firstChild;
            if (!textNode || textNode.nodeType !== Node.TEXT_NODE) {
                throw new Error("Expected a plain-text paragraph");
            }
            const range = document.createRange();
            range.setStart(textNode, 7);
            range.setEnd(textNode, 8);
            const rect = range.getBoundingClientRect();
            return {x: rect.left + rect.width / 2, y: rect.top + 1};
        });

        // 从悬浮条已经显示的状态开始，点击首行上缘也应落在正文里。
        await page.mouse.click(hitPoint.x, hitPoint.y);
        await expect(bodyRows).toHaveCount(2);
        await expect.poll(() => editable.evaluate(element => {
            const selection = getSelection();
            return !!selection?.isCollapsed && element.contains(selection.anchorNode);
        })).toBe(true);
        await page.keyboard.insertText("xyzQA");
        await expect(editable).toContainText("xyzQA");
        await expect(bodyRows).toHaveCount(2);
    });

    test("keeps the last table cell editable and both edge add controls clickable", async ({createTestDocument, page}) => {
        const {editor} = await createTestDocument("Table Edge Add E2E", [
            "| Item | Quantity |",
            "| --- | ---: |",
            "| Alpha | 1 |",
            "| Beta | 2 |",
            "",
            "Paragraph below the table",
        ].join("\n"));
        const table = editor.locator(':scope > [data-type="NodeTable"] table');
        const rows = table.locator("tbody tr");
        const columns = table.locator("thead th");
        const lastCell = rows.last().locator("td").last();
        const tableHeightHandle = page.locator(".protyle-table-control__table-height:visible");
        const visibleConflicts = page.locator([
            ".protyle-table-control__table-height:visible",
            ".protyle-table-control__height:visible",
            '.protyle-table-control [data-type="cell"]:visible',
            ".protyle-table-control__height-guide:visible",
            ".protyle-table-control__width-guide:visible",
        ].join(", "));
        const tableWithHeight = editor.locator(':scope > [data-type="NodeTable"][custom-sy-table-height]');

        await lastCell.hover();
        await expect(tableHeightHandle).toHaveCount(1);
        await hoverTableControl(page, lastCell, "add-row");
        await expect(visibleConflicts).toHaveCount(0);
        await lastCell.click();
        await expect(lastCell.locator(".table__cell-editor")).toBeVisible();
        await expect(tableHeightHandle).toHaveCount(1);
        await expect(rows).toHaveCount(2);
        await expect(columns).toHaveCount(2);
        await page.keyboard.press("Escape");

        const firstCell = rows.first().locator("td").first();
        await hoverTableControl(page, firstCell, "add-row");
        await expect(visibleConflicts).toHaveCount(0);
        await getVisibleTableControl(page, "add-row").click();
        await expect(rows).toHaveCount(3);
        await expect(columns).toHaveCount(2);
        await expect(tableWithHeight).toHaveCount(0);

        await hoverTableControl(page, firstCell, "add-column");
        await expect(visibleConflicts).toHaveCount(0);
        await getVisibleTableControl(page, "add-column").click();
        await expect(columns).toHaveCount(3);
        await expect(rows).toHaveCount(3);
        await expect(tableWithHeight).toHaveCount(0);
        await expect(editor.locator(':scope > [data-type="NodeParagraph"]')).toHaveText("Paragraph below the table");
    });

    test("uses consistent small corners for tables and table controls", async ({
        createTestDocument,
        page,
        siyuanAPI,
    }) => {
        const {docID, editor} = await createTestDocument(
            "Table Corner E2E",
            [
                "| Item | Quantity |",
                "| --- | ---: |",
                "| Alpha | 1 |",
            ].join("\n"),
        );
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        // 表格圆角样式仅在固定表头（custom-pinthead）表格上生效，先启用固定表头并重新加载
        const tableID = await table.getAttribute("data-node-id");
        expect(tableID).toBeTruthy();
        await siyuanAPI.setBlockAttrs(tableID!, {"custom-pinthead": "true"});
        await page.reload();
        const reloadedEditor = await getDocumentEditor(page, docID);
        const reloadedTable = reloadedEditor.locator(':scope > [data-type="NodeTable"]');
        await expect(reloadedTable).toHaveAttribute("custom-pinthead", "true");
        const tableViewport = reloadedTable.locator(":scope > div").first();
        const tableElement = reloadedTable.locator("table");
        const bodyCell = reloadedTable.locator("tbody td").first();
        const lastBodyCell = reloadedTable.locator("tbody td").last();
        const headerCell = reloadedTable.locator("thead th").first();
        const smallRadius = await page.evaluate(() =>
            getComputedStyle(document.documentElement).getPropertyValue("--b3-border-radius-s").trim());
        const getCornerRadii = (element: Locator) => element.evaluate(item => {
            const style = getComputedStyle(item);
            return [
                style.borderTopLeftRadius,
                style.borderTopRightRadius,
                style.borderBottomRightRadius,
                style.borderBottomLeftRadius,
            ];
        });
        const roundedCorners = [smallRadius, smallRadius, smallRadius, smallRadius];
        await expect.poll(() => getCornerRadii(tableElement)).toEqual(roundedCorners);
        await expect(tableViewport).toHaveCSS("overflow", "auto");

        // #18537 后表格圆角恒定，控制手柄的圆角体现在内层图标上，这里校验控件可见性
        await hoverTableControl(page, headerCell, "row");
        await expect.poll(() => getCornerRadii(tableElement)).toEqual(roundedCorners);
        await expect(getVisibleTableControl(page, "row")).toBeVisible();

        await hoverTableControl(page, bodyCell, "row");
        await expect.poll(() => getCornerRadii(tableElement)).toEqual(roundedCorners);
        await expect(getVisibleTableControl(page, "row")).toBeVisible();

        await hoverTableControl(page, bodyCell, "column");
        await expect.poll(() => getCornerRadii(tableElement)).toEqual(roundedCorners);
        await expect(getVisibleTableControl(page, "column")).toBeVisible();

        await hoverTableControl(page, lastBodyCell, "column");
        await expect.poll(() => getCornerRadii(tableElement)).toEqual(roundedCorners);
        await expect(getVisibleTableControl(page, "column")).toBeVisible();

        await hoverTableControl(page, bodyCell, "add-row");
        await expect.poll(() => getCornerRadii(tableElement)).toEqual(roundedCorners);
        await expect(getVisibleTableControl(page, "add-row")).toBeVisible();

        await hoverTableControl(page, bodyCell, "add-column");
        await expect.poll(() => getCornerRadii(tableElement)).toEqual(roundedCorners);
        await expect(getVisibleTableControl(page, "add-column")).toBeVisible();

        await hoverTableControl(page, bodyCell, "cell");
        await expect.poll(() => getCornerRadii(tableElement)).toEqual(roundedCorners);
        // 单元格手柄仅在光标位于单元格内时显示（#18537），悬停不触发，这里只校验表格圆角不变
        await bodyCell.click();
        await expect(bodyCell.locator(".table__cell-editor")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(getVisibleTableControl(page, "cell")).toBeVisible();
    });

    test("positions a slim row control on the logical row covered by a merged cell", async ({
        createTestDocument,
        page,
    }) => {
        const {editor} = await createTestDocument(
            "Table Merged Logical Row Control E2E",
            [
                "| Item | Quantity | Status |",
                "| --- | ---: | --- |",
                "| Alpha | 1 | Ready |",
                "| Beta | 2 | Done |",
            ].join("\n"),
        );
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const firstColumnCells = table.locator("tbody tr td:first-child");
        await mergeTableCells(page, firstColumnCells.nth(0), firstColumnCells.nth(1));
        const mergedCell = firstColumnCells.first();
        await expect(mergedCell).toHaveAttribute("rowspan", "2");
        await mergedCell.scrollIntoViewIfNeeded();

        const bodyRows = table.locator("tbody tr");
        const mergedCellBox = await mergedCell.boundingBox();
        const firstRowBox = await bodyRows.nth(0).boundingBox();
        const secondRowBox = await bodyRows.nth(1).boundingBox();
        expect(mergedCellBox).not.toBeNull();
        expect(firstRowBox).not.toBeNull();
        expect(secondRowBox).not.toBeNull();
        // 命中第一列合并单元格覆盖第二行的部分，避开表格底部居中的高度手柄。
        await mergedCell.hover({position: {
            x: Math.min(16, mergedCellBox!.width / 2),
            y: secondRowBox!.y + secondRowBox!.height / 2 - mergedCellBox!.y,
        }});
        const rowControl = getVisibleTableControl(page, "row");
        await expect(rowControl).toBeVisible();
        const rowControlBox = await rowControl.boundingBox();
        expect(rowControlBox).not.toBeNull();
        expect(rowControlBox!.width).toBeCloseTo(16, 0);
        expect(rowControlBox!.height).toBeCloseTo(firstRowBox!.height, 0);
        // #18537 后合并单元格的行手柄锚定在合并单元格的起始行（合并区域的锚点行），
        // 允许 2px 的像素取整误差
        expect(Math.abs((rowControlBox!.y + rowControlBox!.height / 2) -
            (firstRowBox!.y + firstRowBox!.height / 2))).toBeLessThan(2);

        await rowControl.click({modifiers: [PRIMARY_MODIFIER]});
        const selection = page.locator(".protyle-table-control__selection:visible");
        await expect(selection).toHaveCount(1);
        const selectionBox = await selection.boundingBox();
        expect(selectionBox).not.toBeNull();
        expect(selectionBox!.y).toBeCloseTo(firstRowBox!.y, 0);
        expect(selectionBox!.y + selectionBox!.height)
            .toBeCloseTo(secondRowBox!.y + secondRowBox!.height, 0);
    });

    test("copies and pastes a table with a new block ID and preserved structure", async ({
        baseURL,
        context,
        createTestDocument,
        page,
        siyuanAPI,
    }) => {
        await allowClipboard(context, baseURL);
        const {docID, editor} = await createTestDocument(
            "Table Copy Paste E2E",
            [
                "| Name | Status |",
                "| --- | --- |",
                "| Alpha | Ready |",
                "| Beta | Done |",
                "",
                "Paste anchor",
            ].join("\n"),
        );
        const sourceTable = editor.locator(':scope > [data-type="NodeTable"]');
        const sourceID = await sourceTable.getAttribute("data-node-id");
        expect(sourceID).toBeTruthy();
        // 点击单元格内的内容以命中块级选择（表格 div 右侧空白区不参与块选择）
        await sourceTable.locator("tbody td").first().click({modifiers: [PRIMARY_MODIFIER]});
        await expect(sourceTable).toHaveClass(/protyle-wysiwyg--select/);
        await page.keyboard.press("ControlOrMeta+C");
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("Alpha");

        const anchor = editor.locator(':scope > [data-type="NodeParagraph"]').filter({hasText: "Paste anchor"});
        await focusAtEnd(anchor);
        await requestTransaction(page, () => page.keyboard.press("Enter"));
        const existenceCheck = page.waitForResponse(response =>
            new URL(response.url()).pathname === "/api/block/checkBlocksExist", {timeout: 30000});
        await page.keyboard.press("ControlOrMeta+V");
        await existenceCheck;

        const tables = editor.locator(':scope > [data-type="NodeTable"]');
        await expect(tables).toHaveCount(2);
        const copiedTable = tables.nth(1);
        const copiedID = await copiedTable.getAttribute("data-node-id");
        expect(copiedID).toBeTruthy();
        expect(copiedID).not.toBe(sourceID);
        await expect.poll(() => getDOMTableState(copiedTable), {timeout: 30000}).toEqual({
            body: [["Alpha", "Ready"], ["Beta", "Done"]],
            duplicateIDs: 0,
            head: [["Name", "Status"]],
        });
        await expect.poll(() => getPersistedTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({
            aligns: 2,
            columns: [2, 2, 2],
            duplicateIDs: 0,
            mismatchedPropertyIDs: 0,
            tableCount: 2,
        });

        await page.reload();
        const reloadedEditor = await getDocumentEditor(page, docID);
        const reloadedTables = reloadedEditor.locator(':scope > [data-type="NodeTable"]');
        await expect(reloadedTables).toHaveCount(2);
        await expect.poll(() => getDOMTableState(reloadedTables.nth(1)), {timeout: 30000}).toEqual({
            body: [["Alpha", "Ready"], ["Beta", "Done"]],
            duplicateIDs: 0,
            head: [["Name", "Status"]],
        });
    });

    test("selects discontinuous rows and clears the selection without a page error", async ({
        createTestDocument,
        page,
    }) => {
        const {editor} = await createTestDocument(
            "Table Discontinuous Row Selection E2E",
            [
                "| Item | Quantity | Status |",
                "| --- | ---: | --- |",
                "| Alpha | 1 | Ready |",
                "| Beta | 2 | Done |",
                "| Gamma | 3 | Waiting |",
            ].join("\n"),
        );
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const firstCells = table.locator("tbody tr td:first-child");
        const pageErrors: string[] = [];
        page.on("pageerror", error => pageErrors.push(error.message));

        await clickTableControl(page, firstCells.nth(0), "row");
        await clickTableControl(page, firstCells.nth(2), "row");
        const copied = await copyTableControlSelection(page);
        expect(copied).toMatchObject({
            body: [["Gamma", "3", "Waiting"]],
            columnCount: 3,
            defaultPrevented: true,
            hasSiyuanComment: true,
            head: [["Alpha", "1", "Ready"]],
            nodeType: "NodeTable",
            plain: "Alpha\t1\tReady\nGamma\t3\tWaiting",
        });
        expect(copied.types).toEqual(expect.arrayContaining(["text/html", "text/plain", "text/siyuan"]));

        await clickTableControl(page, firstCells.nth(0), "row");
        await expect.poll(() => copyTableControlSelection(page)).toMatchObject({
            body: [],
            head: [["Gamma", "3", "Waiting"]],
            plain: "Gamma\t3\tWaiting",
        });
        await clickTableControl(page, firstCells.nth(2), "row");
        await expect.poll(() => copyTableControlSelection(page)).toMatchObject({
            defaultPrevented: false,
            plain: "",
            types: [],
        });
        expect(pageErrors).toEqual([]);
    });

    test("copies discontinuous columns as a valid SiYuan table", async ({
        createTestDocument,
        page,
    }) => {
        const {editor} = await createTestDocument(
            "Table Discontinuous Column Selection E2E",
            [
                "| Item | Quantity | Status |",
                "| --- | ---: | --- |",
                "| Alpha | 1 | Ready |",
                "| Beta | 2 | Done |",
                "| Gamma | 3 | Waiting |",
            ].join("\n"),
        );
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const headerCells = table.locator("thead th");
        await clickTableControl(page, headerCells.nth(0), "column");
        await clickTableControl(page, headerCells.nth(2), "column");

        const copied = await copyTableControlSelection(page);
        expect(copied).toMatchObject({
            body: [["Alpha", "Ready"], ["Beta", "Done"], ["Gamma", "Waiting"]],
            columnCount: 2,
            defaultPrevented: true,
            hasSiyuanComment: true,
            head: [["Item", "Status"]],
            nodeType: "NodeTable",
            plain: "Item\tStatus\nAlpha\tReady\nBeta\tDone\nGamma\tWaiting",
        });
        expect(copied.types).toEqual(expect.arrayContaining(["text/html", "text/plain", "text/siyuan"]));
    });

    test("shows table control descriptions and current cell style states", async ({
        createTestDocument,
        page,
    }) => {
        const {editor} = await createTestDocument(
            "Table Control State E2E",
            [
                "| Item | Quantity | Status |",
                "| --- | ---: | --- |",
                "| Alpha | 1 | Ready |",
                "| Beta | 2 | Done |",
            ].join("\n"),
        );
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const firstCell = table.locator("tbody tr").first().locator("td").first();
        const secondCell = table.locator("tbody tr").last().locator("td").first();
        const labels = await page.evaluate(() => ({
            addColumn: window.siyuan.languages.tableAddColumnTip,
            addRow: window.siyuan.languages.tableAddRowTip,
            alignRight: window.siyuan.languages.alignRight,
            cell: window.siyuan.languages.more,
            color: window.siyuan.languages.colorPrimary,
            column: window.siyuan.languages.column,
            default: window.siyuan.languages.default,
            defaultHorizontal: window.siyuan.languages.useDefaultHorizontalAlign,
            row: window.siyuan.languages.row,
        }));

        await firstCell.hover();
        for (const [type, label] of [
            ["row", labels.row],
            ["column", labels.column],
            ["cell", labels.cell],
            ["add-row", labels.addRow],
            ["add-column", labels.addColumn],
        ] as const) {
            await hoverTableControl(page, firstCell, type);
            const control = page.locator(`.protyle-table-control [data-type="${type}"]:visible`);
            await expect(control).toHaveCount(1);
            await expect(control).toHaveAttribute("type", "button");
            await expect(control).toHaveAttribute("aria-label", label);
            if (type === "row" || type === "column") {
                await expect(control).not.toHaveClass(/ariaLabel/);
            } else {
                await expect(control).toHaveClass(/ariaLabel/);
            }
        }

        let menu = await openTableControlMenu(page, firstCell, "cell");
        let colorItem = getMenuItemByLabel(page, menu, labels.color);
        let colorSubmenu = colorItem.locator(":scope > .b3-menu__submenu");
        let colorButtons = colorSubmenu.locator(".color__square");
        let defaultColorButton = colorSubmenu.locator('.color__square[data-color=""]');
        let firstColorButton = colorSubmenu.locator('.color__square[data-color="var(--b3-font-background1)"]');
        await expect(colorButtons).toHaveCount(14);
        await expect(defaultColorButton).toHaveAttribute("type", "button");
        await expect(defaultColorButton).toHaveAttribute("aria-label", labels.default);
        await expect(defaultColorButton).toHaveClass(/color__square--current/);
        await expect(firstColorButton).not.toHaveClass(/color__square--current/);
        await colorItem.hover();
        await expect(firstColorButton).toBeVisible();
        await requestTransaction(page, () => firstColorButton.click());

        menu = await openTableControlMenu(page, firstCell, "cell");
        colorItem = getMenuItemByLabel(page, menu, labels.color);
        colorSubmenu = colorItem.locator(":scope > .b3-menu__submenu");
        colorButtons = colorSubmenu.locator(".color__square");
        defaultColorButton = colorSubmenu.locator('.color__square[data-color=""]');
        firstColorButton = colorSubmenu.locator('.color__square[data-color="var(--b3-font-background1)"]');
        await expect(defaultColorButton).not.toHaveClass(/color__square--current/);
        await expect(firstColorButton).toHaveClass(/color__square--current/);
        // 对齐方式子菜单项需先展开子菜单，再通过稳定的 data-id 点击
        const alignmentLabel = await page.evaluate(() => window.siyuan.languages.alignment);
        await getMenuItemByLabel(page, menu, alignmentLabel).hover();
        const alignRightItem = menu.locator('[data-id="alignRight"]');
        await expect(alignRightItem).toBeVisible();
        await requestTransaction(page, () => alignRightItem.click());

        menu = await openTableControlMenu(page, firstCell, "cell");
        // 子菜单项需先展开对齐方式子菜单才会渲染
        await getMenuItemByLabel(page, menu, alignmentLabel).hover();
        await expect(menu.locator('[data-id="alignRight"] .b3-menu__checked')).toHaveCount(1);
        await expect(menu.locator('[data-id="useDefaultHorizontalAlign"] .b3-menu__checked')).toHaveCount(0);
        await expect(menu.locator(":scope > .b3-menu__items > .b3-menu__separator")).toHaveCount(3);

        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await expect(page.locator("#commonMenu:not(.fn__none)")).toHaveCount(0);
        await dragSelectCells(page, firstCell, secondCell);
        menu = await openTableControlMenu(page, secondCell, "cell");
        colorItem = getMenuItemByLabel(page, menu, labels.color);
        colorSubmenu = colorItem.locator(":scope > .b3-menu__submenu");
        await expect(colorSubmenu.locator(".color__square--current")).toHaveCount(0);
        await getMenuItemByLabel(page, menu, alignmentLabel).hover();
        await expect(menu.locator('[data-id="alignRight"] .b3-menu__checked')).toHaveCount(0);
        await expect(menu.locator('[data-id="useDefaultHorizontalAlign"] .b3-menu__checked')).toHaveCount(0);
    });

    test("keeps merged-cell drag and duplicate actions disabled while allowing deletion", async ({
        createTestDocument,
        page,
    }) => {
        const {editor} = await createTestDocument(
            "Table Merged Action State E2E",
            [
                "| Item | Quantity | Status |",
                "| --- | ---: | --- |",
                "| Alpha | 1 | Ready |",
                "| Beta | 2 | Done |",
            ].join("\n"),
        );
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const firstRowCells = table.locator("tbody tr").first().locator("td");
        const secondRowCells = table.locator("tbody tr").nth(1).locator("td");
        // #18537 后单元格多选通过拖拽框选完成，再右键选中的单元格打开菜单合并
        await dragSelectCells(page, firstRowCells.nth(0), secondRowCells.nth(0));
        await secondRowCells.nth(0).click({button: "right"});
        let menu = page.locator("#commonMenu:not(.fn__none)");
        await expect(menu).toBeVisible();
        const labels = await page.evaluate(() => ({
            splitMergedCellTip: window.siyuan.languages.splitMergedCellTip,
            deleteRow: window.siyuan.languages["delete-row"],
            duplicate: window.siyuan.languages.duplicateCopy,
            merge: window.siyuan.languages.mergeCell,
        }));
        await requestTransaction(page, () => getMenuItemByLabel(page, menu, labels.merge).click());

        const mergedCell = table.locator("tbody tr").first().locator("td").first();
        await hoverTableControl(page, mergedCell, "row");
        const rowControl = getVisibleTableControl(page, "row");
        await expect(rowControl).toHaveClass(/protyle-table-control__handle--drag-disabled/);
        await expect(rowControl).toHaveCSS("cursor", "pointer");
        await hoverTableControl(page, mergedCell, "column");
        const columnControl = getVisibleTableControl(page, "column");
        await expect(columnControl).toHaveClass(/protyle-table-control__handle--drag-disabled/);
        await expect(columnControl).toHaveCSS("cursor", "pointer");

        menu = await openTableControlMenu(page, mergedCell, "row");
        const duplicateItem = getMenuItemByLabel(page, menu, labels.duplicate);
        const deleteItem = getMenuItemByLabel(page, menu, labels.deleteRow);
        await expect(duplicateItem).toBeDisabled();
        await expect(deleteItem).toBeEnabled();
        await expect(duplicateItem.locator(":scope > .b3-menu__action")).toHaveAttribute("aria-label",
            labels.splitMergedCellTip);
        await expect(deleteItem.locator(":scope > .b3-menu__action")).toHaveCount(0);
        await expect(menu.locator(":scope > .b3-menu__items > .b3-menu__separator")).toHaveCount(4);
    });

    test("merges header and body cells into a persistent multi-row header", async ({
        createTestDocument,
        page,
        siyuanAPI,
    }) => {
        const {docID, editor} = await createTestDocument(
            "Table Header Body Merge State E2E",
            [
                "| Item | Quantity | Status |",
                "| --- | ---: | --- |",
                "| Alpha | 1 | Ready |",
                "| Beta | 2 | Done |",
            ].join("\n"),
        );
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const headerCell = table.locator("thead th").first();
        const bodyCell = table.locator("tbody td").first();
        await dragSelectCells(page, headerCell, bodyCell);
        await bodyCell.click({button: "right"});

        const menu = page.locator("#commonMenu:not(.fn__none)");
        await expect(menu).toBeVisible();
        const mergeLabel = await page.evaluate(() => window.siyuan.languages.mergeCell);
        const mergeItem = getMenuItemByLabel(page, menu, mergeLabel);
        await expect(mergeItem).toBeEnabled();
        await requestTransaction(page, () => mergeItem.click());
        const expected = {
            body: [["Beta", "2", "Done"]],
            duplicateIDs: 0,
            head: [["ItemAlpha", "Quantity", "Status"], ["", "1", "Ready"]],
        };
        await expect.poll(() => getDOMTableState(table)).toEqual(expected);
        await expect(table.locator("thead th").first()).toHaveAttribute("rowspan", "2");
        await expect.poll(() => getPersistedMergedCells(siyuanAPI, docID), {timeout: 30000}).toEqual([
            {colspan: 1, column: 0, row: 0, rowspan: 2},
        ]);
        await page.reload();
        const reloadedTable = (await getDocumentEditor(page, docID)).locator(':scope > [data-type="NodeTable"]');
        await expect.poll(() => getDOMTableState(reloadedTable)).toEqual(expected);
        await expect(reloadedTable.locator("thead th").first()).toHaveAttribute("rowspan", "2");
        await assertValidTableDOM(reloadedTable);
    });

    test("clears rectangle-selected cells and persists the result", async ({
        createTestDocument,
        page,
    }) => {
        // #18537 后单元格多选通过拖拽框选矩形区域完成，替代旧版手柄点击的不连续选择
        const {docID, editor} = await createTestDocument(
            "Table Discontinuous Cell Selection E2E",
            [
                "| Item | Quantity | Status |",
                "| --- | ---: | --- |",
                "| Alpha | 1 | Ready |",
                "| Beta | 2 | Done |",
            ].join("\n"),
        );
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const alpha = table.locator("tbody tr").nth(0).locator("td").nth(0);
        const done = table.locator("tbody tr").nth(1).locator("td").nth(2);
        await dragSelectCells(page, alpha, done);

        await done.click({button: "right"});
        const menu = page.locator("#commonMenu:not(.fn__none)");
        await expect(menu).toBeVisible();
        const clearLabel = await page.evaluate(() => window.siyuan.languages.clear);
        const clearItem = menu.locator(".b3-menu__item", {
            has: page.locator(".b3-menu__label", {hasText: clearLabel}),
        }).first();
        await expect(clearItem).toBeVisible();
        await requestTransaction(page, () => clearItem.click());

        const clearedState = {
            body: [["", "", ""], ["", "", ""]],
            duplicateIDs: 0,
            head: [["Item", "Quantity", "Status"]],
        };
        await expect.poll(() => getDOMTableState(table)).toEqual(clearedState);
        await page.reload();
        const reloadedEditor = await getDocumentEditor(page, docID);
        await expect.poll(() => getDOMTableState(
            reloadedEditor.locator(':scope > [data-type="NodeTable"]'),
        ), {timeout: 30000}).toEqual(clearedState);
    });

    test("inserts rows and columns and restores the table structure with undo and redo", async ({
        createTestDocument,
        page,
        siyuanAPI,
    }) => {
        const {docID, editor} = await createTestDocument(
            "Table Insert Structure E2E",
            [
                "| Item | Quantity | Status |",
                "| --- | ---: | --- |",
                "| Alpha | 1 | Ready |",
                "| Beta | 2 | Done |",
            ].join("\n"),
        );
        const table = editor.locator(':scope > [data-type="NodeTable"]');

        await chooseTableStructureAction(page, table.locator("tbody tr").first().locator("td").nth(1), "insertRowBelow");
        await expect.poll(() => getDOMTableState(table)).toEqual({
            body: [["Alpha", "1", "Ready"], ["", "", ""], ["Beta", "2", "Done"]],
            duplicateIDs: 0,
            head: [["Item", "Quantity", "Status"]],
        });

        await chooseTableStructureAction(page, table.locator("thead th").nth(1), "insertColumnRight");
        const expandedState = {
            body: [["Alpha", "1", "", "Ready"], ["", "", "", ""], ["Beta", "2", "", "Done"]],
            duplicateIDs: 0,
            head: [["Item", "Quantity", "", "Status"]],
        };
        await expect.poll(() => getDOMTableState(table)).toEqual(expandedState);
        await expect.poll(() => getPersistedTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({
            aligns: 4,
            columns: [4, 4, 4, 4],
            duplicateIDs: 0,
            mismatchedPropertyIDs: 0,
            tableCount: 1,
        });

        await requestHistoryAction(page, table, "undo");
        await expect.poll(() => getDOMTableState(table)).toEqual({
            body: [["Alpha", "1", "Ready"], ["", "", ""], ["Beta", "2", "Done"]],
            duplicateIDs: 0,
            head: [["Item", "Quantity", "Status"]],
        });
        await requestHistoryAction(page, table, "undo");
        await expect.poll(() => getDOMTableState(table)).toEqual({
            body: [["Alpha", "1", "Ready"], ["Beta", "2", "Done"]],
            duplicateIDs: 0,
            head: [["Item", "Quantity", "Status"]],
        });

        await requestHistoryAction(page, table, "redo");
        await requestHistoryAction(page, table, "redo");
        await expect.poll(() => getDOMTableState(table)).toEqual(expandedState);

        await page.reload();
        const reloadedEditor = await getDocumentEditor(page, docID);
        await expect.poll(() => getDOMTableState(
            reloadedEditor.locator(':scope > [data-type="NodeTable"]'),
        ), {timeout: 30000}).toEqual(expandedState);
    });

    test("deletes a row and column and persists the restored transaction", async ({
        createTestDocument,
        page,
        siyuanAPI,
    }) => {
        const {docID, editor} = await createTestDocument(
            "Table Delete Structure E2E",
            [
                "| Item | Quantity | Status |",
                "| --- | ---: | --- |",
                "| Alpha | 1 | Ready |",
                "| Beta | 2 | Done |",
                "| Gamma | 3 | Waiting |",
            ].join("\n"),
        );
        const table = editor.locator(':scope > [data-type="NodeTable"]');

        await chooseTableStructureAction(page, table.locator("tbody tr").nth(1).locator("td").nth(1), "deleteRow");
        await expect.poll(() => getDOMTableState(table)).toEqual({
            body: [["Alpha", "1", "Ready"], ["Gamma", "3", "Waiting"]],
            duplicateIDs: 0,
            head: [["Item", "Quantity", "Status"]],
        });

        await chooseTableStructureAction(page, table.locator("thead th").nth(1), "deleteColumn");
        const reducedState = {
            body: [["Alpha", "Ready"], ["Gamma", "Waiting"]],
            duplicateIDs: 0,
            head: [["Item", "Status"]],
        };
        await expect.poll(() => getDOMTableState(table)).toEqual(reducedState);
        await expect.poll(() => getPersistedTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({
            aligns: 2,
            columns: [2, 2, 2],
            duplicateIDs: 0,
            mismatchedPropertyIDs: 0,
            tableCount: 1,
        });

        await requestHistoryAction(page, table, "undo");
        await requestHistoryAction(page, table, "undo");
        await expect.poll(() => getDOMTableState(table)).toEqual({
            body: [["Alpha", "1", "Ready"], ["Beta", "2", "Done"], ["Gamma", "3", "Waiting"]],
            duplicateIDs: 0,
            head: [["Item", "Quantity", "Status"]],
        });

        await requestHistoryAction(page, table, "redo");
        await requestHistoryAction(page, table, "redo");
        await expect.poll(() => getDOMTableState(table)).toEqual(reducedState);

        await page.reload();
        const reloadedEditor = await getDocumentEditor(page, docID);
        await expect.poll(() => getDOMTableState(
            reloadedEditor.locator(':scope > [data-type="NodeTable"]'),
        ), {timeout: 30000}).toEqual(reducedState);
    });

    test("deletes a column through a horizontally merged cell and persists the shrunken span", async ({
        createTestDocument,
        page,
        siyuanAPI,
    }) => {
        const {docID, editor} = await createTestDocument(
            "Table Delete Column Through Merged Cell E2E",
            [
                "| Item | Quantity | Status |",
                "| --- | ---: | --- |",
                "| Horizontal | Covered | Ready |",
                "| Alpha | 1 | Done |",
            ].join("\n"),
        );
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const firstBodyRow = table.locator("tbody tr").first();
        await mergeTableCells(page, firstBodyRow.locator("td").nth(0), firstBodyRow.locator("td").nth(1));

        const mergedState = {
            body: [["HorizontalCovered", "", "Ready"], ["Alpha", "1", "Done"]],
            duplicateIDs: 0,
            head: [["Item", "Quantity", "Status"]],
        };
        await expect.poll(() => getDOMTableState(table)).toEqual(mergedState);
        await expect(firstBodyRow.locator("td").first()).toHaveAttribute("colspan", "2");
        await expect.poll(() => getPersistedMergedCells(siyuanAPI, docID), {timeout: 30000}).toEqual([
            {colspan: 2, column: 0, row: 1, rowspan: 1},
        ]);

        await chooseTableStructureAction(page, table.locator("tbody tr").nth(1).locator("td").first(), "deleteColumn");
        const reducedState = {
            body: [["HorizontalCovered", "Ready"], ["1", "Done"]],
            duplicateIDs: 0,
            head: [["Quantity", "Status"]],
        };
        await expect.poll(() => getDOMTableState(table)).toEqual(reducedState);
        await expect.poll(() => getPersistedTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({
            aligns: 2,
            columns: [2, 2, 2],
            duplicateIDs: 0,
            mismatchedPropertyIDs: 0,
            tableCount: 1,
        });
        await expect.poll(() => getPersistedMergedCells(siyuanAPI, docID), {timeout: 30000}).toEqual([]);

        await requestHistoryAction(page, table, "undo");
        await expect.poll(() => getDOMTableState(table)).toEqual(mergedState);
        await expect(table.locator("tbody tr").first().locator("td").first()).toHaveAttribute("colspan", "2");

        await requestHistoryAction(page, table, "redo");
        await expect.poll(() => getDOMTableState(table)).toEqual(reducedState);

        await page.reload();
        const reloadedEditor = await getDocumentEditor(page, docID);
        const reloadedTable = reloadedEditor.locator(':scope > [data-type="NodeTable"]');
        await expect.poll(() => getDOMTableState(reloadedTable), {timeout: 30000}).toEqual(reducedState);
        await expect(reloadedTable.locator("[colspan], [rowspan]")).toHaveCount(0);
    });

    test("deletes a row through a vertically merged cell and persists the migrated content", async ({
        createTestDocument,
        page,
        siyuanAPI,
    }) => {
        const {docID, editor} = await createTestDocument(
            "Table Delete Row Through Merged Cell E2E",
            [
                "| Item | Quantity | Status |",
                "| --- | ---: | --- |",
                "| Alpha | 1 | Ready |",
                "| Beta | 2 | Done |",
                "| Gamma | 3 | Waiting |",
            ].join("\n"),
        );
        const table = editor.locator(':scope > [data-type="NodeTable"]');
        const bodyRows = table.locator("tbody tr");
        await mergeTableCells(page, bodyRows.nth(0).locator("td").nth(2), bodyRows.nth(1).locator("td").nth(2));

        const mergedState = {
            body: [["Alpha", "1", "ReadyDone"], ["Beta", "2", ""], ["Gamma", "3", "Waiting"]],
            duplicateIDs: 0,
            head: [["Item", "Quantity", "Status"]],
        };
        await expect.poll(() => getDOMTableState(table)).toEqual(mergedState);
        await expect(bodyRows.first().locator("td").nth(2)).toHaveAttribute("rowspan", "2");
        await expect.poll(() => getPersistedMergedCells(siyuanAPI, docID), {timeout: 30000}).toEqual([
            {colspan: 1, column: 2, row: 1, rowspan: 2},
        ]);

        await chooseTableStructureAction(page, bodyRows.first().locator("td").first(), "deleteRow");
        const reducedState = {
            body: [["Beta", "2", "ReadyDone"], ["Gamma", "3", "Waiting"]],
            duplicateIDs: 0,
            head: [["Item", "Quantity", "Status"]],
        };
        await expect.poll(() => getDOMTableState(table)).toEqual(reducedState);
        await expect.poll(() => getPersistedTableState(siyuanAPI, docID), {timeout: 30000}).toMatchObject({
            aligns: 3,
            columns: [3, 3, 3],
            duplicateIDs: 0,
            mismatchedPropertyIDs: 0,
            tableCount: 1,
        });
        await expect.poll(() => getPersistedMergedCells(siyuanAPI, docID), {timeout: 30000}).toEqual([]);

        await requestHistoryAction(page, table, "undo");
        await expect.poll(() => getDOMTableState(table)).toEqual(mergedState);
        await expect(table.locator("tbody tr").first().locator("td").nth(2)).toHaveAttribute("rowspan", "2");

        await requestHistoryAction(page, table, "redo");
        await expect.poll(() => getDOMTableState(table)).toEqual(reducedState);

        await page.reload();
        const reloadedEditor = await getDocumentEditor(page, docID);
        const reloadedTable = reloadedEditor.locator(':scope > [data-type="NodeTable"]');
        await expect.poll(() => getDOMTableState(reloadedTable), {timeout: 30000}).toEqual(reducedState);
        await expect(reloadedTable.locator("[colspan], [rowspan]")).toHaveCount(0);
    });
});
