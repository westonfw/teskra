const statusLine = document.querySelector('#status')
const address = document.querySelector('#address')
async function connect(target) {
  if (address.disabled) return
  statusLine.className = ''
  statusLine.textContent = target === null ? '正在检查本机服务…' : '正在连接执行主机…'
  const controls = document.querySelectorAll('button,input')
  controls.forEach((element) => {
    element.disabled = true
  })
  try {
    const message = await window.connector.connect(target)
    statusLine.className = message ? 'error' : ''
    statusLine.textContent = message || ''
  } catch {
    statusLine.className = 'error'
    statusLine.textContent = '连接未完成，请检查地址后重试。'
  } finally {
    controls.forEach((element) => {
      element.disabled = false
    })
  }
}
document.querySelector('#local').addEventListener('click', () => void connect(null))
document.querySelector('form').addEventListener('submit', (event) => {
  event.preventDefault()
  void connect(address.value.trim())
})
