import { homedir } from 'node:os';
import { SightImages } from './sight-images.js';

import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import LlmRuntime from '@deepseek-ai/dsh-llm';
import Authorization from '@deepseek-ai/dsh-authorization';
import Credentials from '@deepseek-ai/dsh-credentials-local';
import Auth from '@deepseek-ai/dsh-deepseek-auth';
import Account from '@deepseek-ai/dsh-deepseek-account';
import * as accountModel from '@deepseek-ai/dsh-llm-deepseek-account';
import * as apiKeyModel from '@deepseek-ai/dsh-llm-deepseek-api-key';
import WebRuntime from '@deepseek-ai/dsh-web';
import * as webApi from '@deepseek-ai/dsh-web-deepseek-api';

export class DshRuntime {
  readonly ctx = new Context();
  constructor(readonly provider: string) {}

  async open() {
    await this.ctx.plugin(SightImages);
    await this.ctx.plugin(LlmRuntime);
    const path = join(process.env.DSH_HOME || join(homedir(), '.dsh'), '.credentials.yaml');
    await this.ctx.plugin(Credentials, { path });
    await this.ctx.plugin(Auth);
    if (this.provider === 'deepseek-account') {
      await this.ctx.plugin(Authorization);
      await this.ctx.plugin(Account);
      await this.ctx.plugin(accountModel);
    } else if (this.provider === 'deepseek-official') {
      await this.ctx.plugin(apiKeyModel);
    } else {
      throw Error('AUTO_AGENT_DSH_PROVIDER 应为 deepseek-account 或 deepseek-official。');
    }
    await this.ctx.plugin(WebRuntime);
    const billing = this.provider === 'deepseek-account' ? 'account' : 'api-key';
    await this.ctx.plugin(webApi, { count: 6, searchBilling: billing, fetchBilling: billing });
  }

  close() { return this.ctx.fiber.dispose(); }
}
