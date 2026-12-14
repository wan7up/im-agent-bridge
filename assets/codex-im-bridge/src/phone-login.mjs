import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';

const PIN_WAIT = 3 * 60 * 1000;

// 在手机上发 /微信登录：取微信的绑定二维码发回这个聊天，用户用微信扫码确认后自动接入。
// 一般从飞书发起，这样不用回到电脑前。同一时间只进行一个登录。
export class PhoneWeixinLogin {
  // createLogin() 返回 WeixinLogin，onConfirmed(凭据) 负责保存并开始收微信消息。
  constructor({ createLogin, onConfirmed, qrFile, log, renderQr }) {
    this.createLogin = createLogin;
    this.onConfirmed = onConfirmed;
    this.qrFile = qrFile;
    this.log = log;
    this.renderQr = renderQr ?? ((file, url) => QRCode.toFile(file, url, { width: 480, margin: 2 }));
    this.current = null;
  }

  // 返回要立即回给用户的话。返回 null 表示后面的提示由登录过程自己发。
  start(row, channel, say) {
    if (this.current) return '已经在等扫码了，用上面发的二维码。过期了会自动换新的。';
    const current = { chatKey: row.chat_key, pin: null };
    this.current = current;
    current.done = this.#run(row, channel, say, current).finally(() => {
      this.current = null;
      fs.rmSync(this.qrFile, { force: true });
    });
    return null;
  }

  // 微信要求核对数字时，用户发来的纯数字由这里接走，不转给 Codex。
  intercept(row) {
    const current = this.current;
    const text = row.text?.trim() ?? '';
    if (!current?.pin || row.chat_key !== current.chatKey || !/^\d{4,8}$/.test(text)) return false;
    const resolve = current.pin;
    current.pin = null;
    resolve(text);
    return true;
  }

  async #sendQr(row, channel, qr, count) {
    if (!channel?.replyImage) return false;
    try {
      fs.mkdirSync(path.dirname(this.qrFile), { recursive: true, mode: 0o700 });
      await this.renderQr(this.qrFile, qr.url);
      fs.chmodSync(this.qrFile, 0o600);
      await channel.replyImage(row.message_id, this.qrFile, `cxim-${row.id}-qr${count}`, { chatId: row.chat_id });
      return true;
    } catch (error) {
      this.log?.warn('发送二维码图片失败，改发链接', { error: error.message });
      return false;
    }
  }

  async #run(row, channel, say, current) {
    let pinTries = 0;
    try {
      const runner = await this.createLogin();
      const result = await runner.run({
        onQr: async (qr, count) => {
          const image = await this.#sendQr(row, channel, qr, count);
          const head = count > 1 ? '上一个二维码过期了，这是新的。' : '';
          const how = image
            ? '用微信扫上面的二维码。在同一台手机上可以先长按保存图片，再在微信“扫一扫”里从相册选这张图。'
            : '用微信打开下面的链接，或者把链接生成二维码再扫。';
          await say(`${head}${how}确认后微信里会多一个机器人，给它发消息就会转到这台 Mac 上的 Codex。几分钟内有效。\n\n${qr.url}`, `qr${count}t`);
        },
        onScanned: () => say('已扫码，请在微信里确认。', 'scan'),
        readPin: (retry) => new Promise((resolve) => {
          pinTries += 1;
          const timer = setTimeout(() => { current.pin = null; resolve(null); }, PIN_WAIT);
          current.pin = (value) => { clearTimeout(timer); resolve(value); };
          say(retry ? '数字不对，请再发一次手机微信上显示的数字。' : '微信要求核对数字，请把手机微信上显示的数字直接发过来。', `pin${pinTries}`);
        }),
      });
      if (result.alreadyBound) {
        await say('这个微信已经接入过这台 Mac 了，不用重复绑定。', 'bound');
        return;
      }
      await this.onConfirmed(result);
      this.log?.info('手机扫码接入了微信机器人', { accountId: result.accountId });
      await say('微信已接入。去微信里找到刚绑定的机器人，给它发条消息试试。', 'wxok');
    } catch (error) {
      this.log?.warn('微信扫码登录没有完成', { error: error.message });
      await say(`微信登录没有完成（${error.message}）。可以再发 /微信登录 重试。`, 'wxfail');
    }
  }
}
