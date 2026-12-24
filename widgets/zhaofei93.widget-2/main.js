// 放假日倒计时：算出今天到目标放假日之间还有多少个工作日。
// `widget` 由 FullWidget 自动提供，不用 import。开发者模式下保存就会自动重新加载。

const $ = (id) => document.getElementById(id);
const MS_DAY = 86400000;

/* ---------- 日期工具 ---------- */

// 当天的零点（本地时间）。
function startOfDay(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

// 把设置里的 "2026-01-01" 转成本地日期；没填或填错返回 null。
function parseDate(value) {
  const m = String(value == null ? "" : value).match(/^(\d{4})\D*(\d{1,2})\D*(\d{1,2})/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return isNaN(d.getTime()) ? null : d;
}

// 两个零点之间差多少个自然日。
function dayDiff(a, b) {
  return Math.round((b - a) / MS_DAY);
}

// [from, to) 之间的工作日数，只排除周六、周日。
function countWorkdays(from, to) {
  const days = dayDiff(from, to);
  if (days <= 0) return 0;

  let n = Math.floor(days / 7) * 5;
  let weekday = from.getDay();
  for (let i = 0; i < days % 7; i++) {
    if (weekday !== 0 && weekday !== 6) n++;
    weekday = (weekday + 1) % 7;
  }
  return n;
}

// 按用户的语言显示日期。
function formatDate(d) {
  return d.toLocaleDateString(widget.locale, {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
  });
}

/* ---------- 画面 ---------- */

function render() {
  const settings = widget.settings.get();
  const label = String(settings.label || "").trim() || "放假";
  const target = parseDate(settings.targetDate);
  const today = startOfDay(new Date());

  const head = $("head");
  const prefix = $("prefix");
  const days = $("days");
  const unit = $("unit");
  const meta = $("meta");

  // 还没设置目标日期
  if (!target) {
    head.textContent = `距离${label}`;
    prefix.textContent = "";
    days.textContent = "—";
    unit.textContent = "";
    meta.textContent = "在设置里填上目标日期";
    return;
  }

  const diff = dayDiff(today, target);

  // 目标日期已经过去
  if (diff < 0) {
    head.textContent = `${label}已经过去`;
    prefix.textContent = "";
    days.textContent = String(-diff);
    unit.textContent = "天";
    meta.textContent = formatDate(target);
    return;
  }

  // 就是今天
  if (diff === 0) {
    head.textContent = `${label}就是今天`;
    prefix.textContent = "";
    days.textContent = "今天";
    unit.textContent = "";
    meta.textContent = formatDate(target);
    return;
  }

  // 正常倒计时
  const workdays = countWorkdays(today, target);
  head.textContent = `距离${label}`;
  prefix.textContent = "还有";
  days.textContent = String(workdays);
  unit.textContent = "个工作日";
  meta.textContent = settings.showTotal
    ? `${formatDate(target)} · 共 ${diff} 天`
    : formatDate(target);
}

/* ---------- 启动 ---------- */

// 用户在控制中心改了设置，马上重算。
widget.settings.onChange(render);
render();

// 日期每天才变一次，每分钟看一次就够了。
setInterval(render, 60 * 1000);
