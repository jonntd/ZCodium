// @vitest-environment jsdom
// 拉取模型墓碑（modelhubTombstones）单测。
//
// 故障背景（2026-12-02 实机反馈）：模型管理里删掉一个模型后，「拉取模型」永远把它
// 标成「已删除」并禁选——墓碑只能写不能清，删除过的模型再也添加不回来。墓碑只该
// 是「拉取别自动复活」的过滤器，用户显式恢复或模型重新落库后必须能清掉。
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearDeletedModel,
  readDeletedModelIds,
  recordDeletedModel,
} from "@/settings/model-provider-section/modelhubTombstones.js";

const KEY = "zcode-modelhub-deleted:v1";

describe("modelhubTombstones", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("记录后可按渠道读回，且按 id 大小写归一去重", () => {
    recordDeletedModel("p1", "glm-5.3");
    recordDeletedModel("p1", "GLM-5.3");
    recordDeletedModel("p2", "deepseek-v4");

    expect([...readDeletedModelIds("p1")]).toEqual(["glm-5.3"]);
    expect([...readDeletedModelIds("p2")]).toEqual(["deepseek-v4"]);
    expect([...readDeletedModelIds("unknown")]).toEqual([]);
  });

  it("清除单条墓碑：同渠道其它墓碑保留，清空后不留空数组", () => {
    recordDeletedModel("p1", "a");
    recordDeletedModel("p1", "b");

    clearDeletedModel("p1", "A");
    expect([...readDeletedModelIds("p1")]).toEqual(["b"]);

    clearDeletedModel("p1", "b");
    expect([...readDeletedModelIds("p1")]).toEqual([]);
    // 渠道条目整个删掉，而不是留一个空数组在 localStorage 里慢慢堆积。
    expect(JSON.parse(localStorage.getItem(KEY) ?? "{}")).toEqual({});
  });

  it("清除不存在的墓碑是幂等空操作", () => {
    recordDeletedModel("p1", "a");
    clearDeletedModel("p1", "not-there");
    clearDeletedModel("p9", "a");
    expect([...readDeletedModelIds("p1")]).toEqual(["a"]);
    expect([...readDeletedModelIds("p9")]).toEqual([]);
  });

  it("脏数据不影响读取", () => {
    localStorage.setItem(KEY, "{ not json");
    expect([...readDeletedModelIds("p1")]).toEqual([]);
  });
});
