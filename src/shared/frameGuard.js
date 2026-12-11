// 代际令牌防护：任何可能慢于最终定格的计算帧，提交前必须核对自己仍是最新一代。
// 早先慢算帧（例如切换过滤维度触发的底图重栅格）即使晚到，也会被拒绝提交，
// 绝不能倒盖松手后的最终定格画面。

export class FrameGuard {
  constructor() {
    this.latestId = 0;
    this.committedId = 0;
    this.rejected = 0;
  }

  // 开启新一代任务；返回任务 id。
  begin() {
    this.latestId += 1;
    return this.latestId;
  }

  isCurrent(id) {
    return id === this.latestId;
  }

  // 仅最新一代允许提交；返回是否实际提交。
  commit(id, value, apply) {
    if (id !== this.latestId) {
      this.rejected++;
      return false;
    }
    this.committedId = id;
    if (typeof apply === 'function') apply(value);
    return true;
  }
}

// 以可延迟任务演示/复用的异步流水线：work 返回结果，commit 时再次校验代际。
export async function runGuarded(guard, work, apply) {
  const id = guard.begin();
  const value = await work(id);
  return guard.commit(id, value, apply);
}
