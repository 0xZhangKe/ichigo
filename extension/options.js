const repair = document.querySelector("#repair");
const status = document.querySelector("#status");

async function load() {
  const { repairOriginal } = await chrome.storage.local.get("repairOriginal");
  repair.checked = repairOriginal === true;
  repair.disabled = false;
}
chrome.storage.local.onChanged.addListener(changes => {
  if (changes.repairOriginal) repair.checked = changes.repairOriginal.newValue === true;
});
repair.addEventListener("change", async () => {
  repair.disabled = true;
  try {
    await chrome.storage.local.set({ repairOriginal: repair.checked });
    status.textContent = "设置已保存";
  } catch {
    repair.checked = !repair.checked;
    status.textContent = "保存失败，请重试";
  } finally {
    repair.disabled = false;
  }
});
load().catch(() => { status.textContent = "无法读取设置，请刷新页面重试"; });
