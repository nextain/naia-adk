// Refresh the feature setting while the navigation stays mounted.
export function observeAxMessengerStatus(fetchStatus, setStatus, timers = globalThis) {
  let active = true
  let sequence = 0
  let controller
  let interval
  const stopPolling = () => {
    if (interval !== undefined) {
      timers.clearInterval(interval)
      interval = undefined
    }
  }
  const refresh = async () => {
    controller?.abort()
    controller = new AbortController()
    const request = ++sequence
    let enabled = false
    let notFound = false
    try {
      const response = await fetchStatus(controller.signal)
      if (response?.status === 404) {
        notFound = true
      } else {
        enabled = response.ok && (await response.json())?.enabled === true
      }
    } catch {}
    if (active && request === sequence) {
      setStatus(enabled)
      if (notFound) {
        active = false
        stopPolling()
      }
    }
  }
  interval = timers.setInterval(refresh, 5000)
  void refresh()
  return () => { active = false; controller?.abort(); stopPolling() }
}
