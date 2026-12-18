import { describe, expect, it } from 'vitest'
import { isAllowedBannerUrl } from '../src/lib/remote-config'

describe('remote-config isAllowedBannerUrl', () => {
  it('allows trusted HTTPS WechatSync and store URLs', () => {
    expect(isAllowedBannerUrl('https://wechatsync.com/changelog')).toBe(true)
    expect(isAllowedBannerUrl('https://www.wechatsync.com/#install')).toBe(true)
    expect(isAllowedBannerUrl('https://docs.wechatsync.com/guide')).toBe(true)
    expect(isAllowedBannerUrl('https://github.com/wechatsync/Wechatsync/releases')).toBe(true)
    expect(isAllowedBannerUrl('https://chromewebstore.google.com/detail/xxx')).toBe(true)
    expect(isAllowedBannerUrl('https://microsoftedge.microsoft.com/addons/detail/xxx')).toBe(true)
  })

  it('rejects non-HTTPS, untrusted domains, spoofed subdomains, and other GitHub orgs', () => {
    expect(isAllowedBannerUrl('http://www.wechatsync.com/')).toBe(false)
    expect(isAllowedBannerUrl('javascript:alert(1)')).toBe(false)
    expect(isAllowedBannerUrl('https://evil.com/phish')).toBe(false)
    expect(isAllowedBannerUrl('https://wechatsync.com.evil.com/')).toBe(false)
    expect(isAllowedBannerUrl('https://fakewechatsync.com/')).toBe(false)
    expect(isAllowedBannerUrl('https://github.com/attacker/Wechatsync')).toBe(false)
    expect(isAllowedBannerUrl('https://github.com/wechatsync-evil/phishing')).toBe(false)
    expect(isAllowedBannerUrl('https://evil.com@wechatsync.com/')).toBe(false)
    expect(isAllowedBannerUrl('')).toBe(false)
    expect(isAllowedBannerUrl(undefined)).toBe(false)
  })
})
