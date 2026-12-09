import {ElementHandle, JSHandle, Locator, Page} from "@playwright/test";
import {expect, test} from "./fixtures";
import {REDO_SHORTCUT, UNDO_SHORTCUT} from "./helpers/keyboard";
import {getDocumentEditor} from "./helpers/testNotebook";
import {openWorkspace, showFileTree} from "./helpers/runtime";

// Keep the failing first attempt: a successful retry cannot explain why opening
// the source tab failed before the cross-document interaction began.
test.use({trace: "retain-on-failure"});

interface ISyNode {
    ID?: string;
    Data?: string;
    Properties?: Record<string, string>;
    Children?: ISyNode[];
}

const flattenNodes = (node: ISyNode): ISyNode[] => [
    node,
    ...(node.Children || []).flatMap(flattenNodes),
];

const startBlockDrag = async (page: Page, source: Locator) => {
    const id = await source.getAttribute("data-node-id");
    await page.mouse.move(0, 0);
    await source.hover();
    const handle = page.locator(`.protyle-gutters button[data-node-id="${id}"] > span[draggable="true"]`);
    await expect(handle).toBeVisible();
    const endTarget = await handle.locator("xpath=../..").elementHandle() as ElementHandle<HTMLElement>;
    expect(endTarget).not.toBeNull();
    const dataTransfer = await page.evaluateHandle(() => new DataTransfer()) as JSHandle<DataTransfer>;
    await handle.dispatchEvent("dragstart", {dataTransfer});
    await expect.poll(() => dataTransfer.evaluate(transfer => Array.from(transfer.types).join(",")))
        .toContain("nodeparagraph");
    return {dataTransfer, endTarget};
};

const finishBlockMoveAfter = async (session: Awaited<ReturnType<typeof startBlockDrag>>, target: Locator) => {
    await target.evaluate(element => element.classList.add("dragover__bottom"));
    await target.dispatchEvent("drop", {dataTransfer: session.dataTransfer});
    await session.endTarget.dispatchEvent("dragend", {dataTransfer: session.dataTransfer});
    await session.dataTransfer.dispose();
};

const getEditorTab = async (page: Page, editor: Locator) => {
    const tabID = await editor.locator(
        "xpath=ancestor::*[contains(concat(' ', normalize-space(@class), ' '), ' protyle ')][1]",
    ).getAttribute("data-id");
    expect(tabID).toBeTruthy();
    return page.locator(`li[data-type="tab-header"][data-id="${tabID}"]`);
};

const revealDocument = async (page: Page, notebookID: string, docID: string) => {
    const fileTree = page.locator(".sy__file");
    // 文档树面板可能是隐藏停靠栏状态（hideDock 或面板未激活），复用 showFileTree
    // 统一处理停靠栏显示与面板切换，避免依赖持久化布局状态
    const fileTreeInitiallyVisible = await fileTree.locator(".block__logo:visible").isVisible();
    const restoreFileTree = fileTreeInitiallyVisible ? async () => {
    } : await showFileTree(page);
    const documentItem = fileTree.locator(`li.b3-list-item[data-type="navigation-file"][data-node-id="${docID}"]`);
    const treeItems = fileTree.locator(".file-tree__items");
    const initialScrollTop = await treeItems.evaluate(element => element.scrollTop);
    await treeItems.evaluate(element => element.scrollTop = 0);
    const notebookRoot = fileTree.locator(
        `li[data-type="navigation-root"][data-tree-key="notebook:${notebookID}"]`,
    );
    await expect(notebookRoot).toBeVisible();
    if (!await notebookRoot.locator(":scope > .b3-list-item__toggle .b3-list-item__arrow--open").isVisible()) {
        await notebookRoot.locator(":scope > .b3-list-item__toggle").click({force: true});
    }
    // 虚拟化目录只挂载可视区附近的行，逐屏滚动等待目标行进入 DOM。
    await expect.poll(async () => {
        if (await documentItem.isVisible()) {
            return true;
        }
        await treeItems.evaluate(element => {
            element.scrollTop += element.clientHeight * 0.75;
        });
        return false;
    }, {timeout: 30000, intervals: [100, 200, 300]}).toBe(true);
    return {
        documentItem,
        restoreFileTree: async () => {
            await treeItems.evaluate((element, top) => element.scrollTop = top, initialScrollTop);
            await restoreFileTree();
        },
    };
};

test("moves a block across documents and broadcasts undo and redo", async ({
    context,
    createTestDocument,
    page,
    siyuanAPI,
    trackTestDocument,
}) => {
    const destination = await createTestDocument("Cross Document Destination E2E", "Target anchor");
    const sourceTitle = `Cross Document Source E2E ${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    const sourceID = await siyuanAPI.createDocument(
        destination.notebookID,
        sourceTitle,
        "Block moving across documents\n\nSource stays",
    );
    trackTestDocument({id: sourceID, notebookID: destination.notebookID, title: sourceTitle});

    const sourcePage = await context.newPage();
    const destinationPage = await context.newPage();
    let sourceTab: Locator | undefined;
    let restoreFileTree: (() => Promise<void>) | undefined;
    try {
        await openWorkspace(sourcePage, `/?id=${sourceID}`);
        await openWorkspace(destinationPage, `/?id=${destination.docID}`);
        let sourceObserver = await getDocumentEditor(sourcePage, sourceID);
        let destinationObserver = await getDocumentEditor(destinationPage, destination.docID);

        const destinationEditor = destination.editor;
        const destinationTab = await getEditorTab(page, destinationEditor);
        await expect(destinationTab).toBeVisible();
        const revealedSource = await revealDocument(
            page,
            destination.notebookID,
            sourceID,
        );
        const sourceItem = revealedSource.documentItem;
        restoreFileTree = revealedSource.restoreFileTree;
        // 打开源文档是拖拽前置条件。直接在文档标题上触发对应的点击事件，不依赖指针位置或键盘状态。
        const reuseCurrentTab = await page.evaluate(() => window.siyuan.config.fileTree.openFilesUseCurrentTab);
        await sourceItem.locator(":scope > .b3-list-item__text").dispatchEvent("click", {
            button: 0,
            altKey: reuseCurrentTab,
            metaKey: reuseCurrentTab && process.platform === "darwin",
            ctrlKey: reuseCurrentTab && process.platform !== "darwin",
        });
        const sourceEditor = await getDocumentEditor(page, sourceID);
        sourceTab = await getEditorTab(page, sourceEditor);
        await expect(sourceTab).toBeVisible();
        await restoreFileTree();
        restoreFileTree = undefined;
        await expect(destinationTab).toBeVisible();
        const sourceBlock = sourceEditor.locator(':scope > [data-type="NodeParagraph"]')
            .filter({hasText: "Block moving across documents"});
        const sourceStay = sourceEditor.locator(':scope > [data-type="NodeParagraph"]')
            .filter({hasText: "Source stays"});
        const destinationAnchor = destinationEditor.locator(':scope > [data-type="NodeParagraph"]')
            .filter({hasText: "Target anchor"});
        const movedBlockID = await sourceBlock.getAttribute("data-node-id");
        const sourceStayID = await sourceStay.getAttribute("data-node-id");
        const destinationAnchorID = await destinationAnchor.getAttribute("data-node-id");
        expect(movedBlockID).toBeTruthy();
        expect(sourceStayID).toBeTruthy();
        expect(destinationAnchorID).toBeTruthy();

        const persistedState = async () => {
            const [sourceDocument, destinationDocument] = await Promise.all([
                siyuanAPI.readDocument<ISyNode>(sourceID),
                siyuanAPI.readDocument<ISyNode>(destination.docID),
            ]);
            const sourceNodes = flattenNodes(sourceDocument);
            const destinationNodes = flattenNodes(destinationDocument);
            const allIDs = [...sourceNodes, ...destinationNodes].flatMap(node => node.ID ? [node.ID] : []);
            return {
                destinationMovedCount: destinationNodes.filter(node => node.ID === movedBlockID).length,
                destinationTopLevel: (destinationDocument.Children || []).flatMap(node => node.ID ? [node.ID] : []),
                duplicateIDs: allIDs.length - new Set(allIDs).size,
                mismatchedPropertyIDs: [...sourceNodes, ...destinationNodes]
                    .filter(node => node.ID && node.Properties?.id && node.ID !== node.Properties.id).length,
                sourceMovedCount: sourceNodes.filter(node => node.ID === movedBlockID).length,
                sourceTopLevel: (sourceDocument.Children || []).flatMap(node => node.ID ? [node.ID] : []),
            };
        };

        const dragSession = await startBlockDrag(page, sourceBlock);
        await destinationTab.click({force: true});
        await expect(destinationEditor).toBeVisible();
        await finishBlockMoveAfter(dragSession, destinationAnchor);
        await expect(sourceBlock).toHaveCount(0);
        await expect(destinationEditor.locator(`[data-node-id="${movedBlockID}"]`)).toHaveCount(1);
        await expect(sourceObserver.locator(`[data-node-id="${movedBlockID}"]`)).toHaveCount(0);
        await expect(destinationObserver.locator(`[data-node-id="${movedBlockID}"]`)).toHaveCount(1);
        await expect.poll(persistedState).toEqual({
            destinationMovedCount: 1,
            destinationTopLevel: [destinationAnchorID, movedBlockID],
            duplicateIDs: 0,
            mismatchedPropertyIDs: 0,
            sourceMovedCount: 0,
            sourceTopLevel: [sourceStayID],
        });

        await destinationAnchor.locator('[contenteditable="true"]').click();
        await page.keyboard.press(UNDO_SHORTCUT);
        const confirmButton = page.locator("#confirmDialogConfirmBtn");
        await expect(confirmButton).toBeVisible();
        const confirmDialog = confirmButton.locator("xpath=ancestor::*[@data-key='dialog-confirm'][1]");
        await expect(confirmDialog.locator(".ft__breakword")).toContainText(sourceTitle);
        await expect(confirmDialog.locator(".ft__breakword")).toContainText(destination.title);
        await confirmButton.click();

        await expect(sourceEditor.locator(`[data-node-id="${movedBlockID}"]`)).toHaveCount(1);
        await expect(destinationEditor.locator(`[data-node-id="${movedBlockID}"]`)).toHaveCount(0);
        await expect(sourceObserver.locator(`[data-node-id="${movedBlockID}"]`)).toHaveCount(1);
        await expect(destinationObserver.locator(`[data-node-id="${movedBlockID}"]`)).toHaveCount(0);
        await expect.poll(persistedState).toEqual({
            destinationMovedCount: 0,
            destinationTopLevel: [destinationAnchorID],
            duplicateIDs: 0,
            mismatchedPropertyIDs: 0,
            sourceMovedCount: 1,
            sourceTopLevel: [movedBlockID, sourceStayID],
        });

        await destinationAnchor.locator('[contenteditable="true"]').click();
        await page.keyboard.press(REDO_SHORTCUT);
        await expect(sourceEditor.locator(`[data-node-id="${movedBlockID}"]`)).toHaveCount(0);
        await expect(destinationEditor.locator(`[data-node-id="${movedBlockID}"]`)).toHaveCount(1);
        await expect(sourceObserver.locator(`[data-node-id="${movedBlockID}"]`)).toHaveCount(0);
        await expect(destinationObserver.locator(`[data-node-id="${movedBlockID}"]`)).toHaveCount(1);
        await expect.poll(persistedState).toEqual({
            destinationMovedCount: 1,
            destinationTopLevel: [destinationAnchorID, movedBlockID],
            duplicateIDs: 0,
            mismatchedPropertyIDs: 0,
            sourceMovedCount: 0,
            sourceTopLevel: [sourceStayID],
        });

        await Promise.all([sourcePage.reload(), destinationPage.reload()]);
        sourceObserver = await getDocumentEditor(sourcePage, sourceID);
        destinationObserver = await getDocumentEditor(destinationPage, destination.docID);
        await expect(sourceObserver.locator(`[data-node-id="${movedBlockID}"]`)).toHaveCount(0);
        await expect(destinationObserver.locator(`[data-node-id="${movedBlockID}"]`)).toHaveCount(1);
    } finally {
        await restoreFileTree?.();
        await Promise.all([sourcePage.close(), destinationPage.close()]);
        if (sourceTab && await sourceTab.count() > 0) {
            await sourceTab.locator(".item__close").click({force: true});
        }
    }
});
