/**
 * Why `host` answered a request with HTTP `status`, as a sentence the user reads: what happened and what to do, with
 * the status at the end to tell one failure from another. `denied` follows a refusal (401, 403) to say what may let the
 * request in. The kernel and the browser extension word the same answer the same way.
 */
export function statusProblem(host: string, status: number, denied = ''): string {
  const what =
    status === 401 || status === 403
      ? `${host} 拒绝访问${denied}`
      : status === 404 || status === 410
        ? `${host} 上找不到这个页面或文件`
        : status === 429
          ? `${host} 限制了访问次数：稍后重试`
          : status >= 500
            ? `${host} 暂时出错：稍后重试`
            : `${host} 出错`
  return `${what}（状态码 ${status}）`
}
