// @vitest-environment jsdom
// 拉取选择器的「恢复」通路（2026-12-02 实机反馈回归）。
//
// 故障背景：模型管理里删掉模型后重新拉取，该模型显示「已删除」且禁选，用户再也
// 添加不回来——墓碑没有撤销入口。修复后墓碑行提供「恢复」：本行立即可选、立即
// 计入已选，并通过 onRestoreDeleted 让父组件清除持久化墓碑。
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ModelhubModelPickerDialog } from "@/settings/model-provider-section/ModelhubModelPickerDialog.js";

vi.mock("@/i18n/IntlProvider.js", () => ({
  // 断言按 message id 查询（mock 直出 id，不依赖真实词条）。
  useZCodeIntl: () => ({ intl: { formatMessage: ({ id }: { id: string }) => id } }),
}));

const MODELS = [
  { id: "glm-5.3", visionGuess: true },
  { id: "deepseek-v4", visionGuess: false },
];

function renderPicker(options?: {
  deletedIds?: string[];
  onRestoreDeleted?: (modelId: string) => void;
  onConfirm?: (selected: { id: string; vision: boolean }[]) => void;
}) {
  return render(
    createElement(ModelhubModelPickerDialog, {
      open: true,
      onOpenChange: () => {},
      models: MODELS,
      existingIds: [],
      deletedIds: options?.deletedIds ?? [],
      ...(options?.onRestoreDeleted ? { onRestoreDeleted: options.onRestoreDeleted } : {}),
      onConfirm: options?.onConfirm ?? (() => {}),
    }),
  );
}

describe("ModelhubModelPickerDialog 墓碑恢复", () => {
  it("墓碑行默认标「已删除」并提供恢复入口", () => {
    renderPicker({ deletedIds: ["glm-5.3"] });
    expect(screen.getByText("settings.modelhub.pick.deleted")).toBeTruthy();
    expect(screen.getByText("settings.modelhub.pick.restore")).toBeTruthy();
    cleanup();
  });

  it("点「恢复」后墓碑标记消失、该模型可被选中并计入确认结果", () => {
    const onRestoreDeleted = vi.fn();
    const onConfirm = vi.fn();
    renderPicker({ deletedIds: ["glm-5.3"], onRestoreDeleted, onConfirm });

    fireEvent.click(screen.getByText("settings.modelhub.pick.restore"));

    expect(onRestoreDeleted).toHaveBeenCalledWith("glm-5.3");
    expect(screen.queryByText("settings.modelhub.pick.deleted")).toBeNull();

    fireEvent.click(screen.getByTestId("v4-modelhub-picker-confirm"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    const selected = onConfirm.mock.calls[0]![0] as { id: string }[];
    expect(selected.map((item) => item.id)).toContain("glm-5.3");
    cleanup();
  });

  it("未恢复的墓碑行不会被确认带出（防止拉取静默复活已删模型）", () => {
    const onConfirm = vi.fn();
    renderPicker({ deletedIds: ["glm-5.3"], onConfirm });

    // 仅剩的非墓碑模型 deepseek-v4 默认勾选，glm-5.3 仍在墓碑里。
    fireEvent.click(screen.getByTestId("v4-modelhub-picker-confirm"));
    const selected = onConfirm.mock.calls[0]![0] as { id: string }[];
    expect(selected.map((item) => item.id)).toEqual(["deepseek-v4"]);
    cleanup();
  });
});
