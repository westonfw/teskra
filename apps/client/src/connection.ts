export function validateAddress(value: unknown) {
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    !/^(https|http):\/\/[^/?#@\\\s]+\/?$/iu.test(value)
  )
    return
  const url = URL.parse(value)
  if (
    !url ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.port === '0'
  )
    return
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))
    return
  return url.origin
}
