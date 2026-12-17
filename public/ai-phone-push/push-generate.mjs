    /**
     * 邮件模式的触发信请站点代发。个人云自己发不了信——RESEND_API_KEY 和
     * REALITY_BRIDGE_EMAIL_FROM 是站点的环境变量，用户的 Supabase 边缘函数里
     * 没有也不该有。命令行、结果回传、续跑快照全部留在本项目，站点只发那封信。
     * 失败一律只回一句 note：邮件没发出去不该让整个生成任务失败。
     */
    const deliverShortcutEmailViaSite = async (input: {
      userId: string;
      commandId: string;
      resultUrl: string;
      actionId: string;
      actionName: string;
      args: Record<string, unknown>;
    }): Promise<string> => {
      if (!siteOrigin) return ", shortcut email skipped: site origin unknown";
      if (!input.commandId || !input.resultUrl) return ", shortcut email skipped: command incomplete";
      try {
        const tokenResponse = await rest(
          `push_bridge_config?user_id=eq.${encodeURIComponent(input.userId)}&select=site_bridge_token&limit=1`,
        );
        const tokenRows = tokenResponse.ok
          ? await tokenResponse.json() as { site_bridge_token?: string | null }[]
          : [];
        const siteBridgeToken = String(tokenRows[0]?.site_bridge_token || "");
        // 令牌没同步上来，绝大多数是个人云还没跑过新版 schema（site_bridge_token
        // 是后加的列）。这句会经 outbox meta 显示给用户，所以要写成可操作的。
        if (!siteBridgeToken) {
          return ", 站点代发未启用：请到「设置 → 云服务部署」重新部署个人云";
        }

        const response = await fetch(`${siteOrigin}/api/push/shortcut-commands/deliver-email`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            token: siteBridgeToken,
            actionId: input.actionId,
            actionName: input.actionName,
            commandId: input.commandId,
            resultUrl: input.resultUrl,
            arguments: input.args,
          }),
        });
        const data = await response.json().catch(() => ({})) as { ok?: boolean; error?: string };
        return response.ok && data.ok === true
          ? ", shortcut email delivered by site"
          : `, shortcut email failed: ${String(data.error || response.status).slice(0, 80)}`;
      } catch (error) {
        return `, shortcut email failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 80)}`;
      }
    };
    /**
     * 快捷动作投递失败时单独落一条诊断行，而不是往角色那条消息的 meta 上补写。
     *
     * 补写会输给一个竞态：消息行落库并推送之后，用户点开通知，客户端可能在服务端
     * PATCH 之前就把那行读走并 ACK 掉——恰好在"投递失败 + 用户立刻点通知"这种
     * 情况下丢掉错误。诊断行是在投递之后才创建的，不存在赶不上的问题。
     *
     * trigger_key 必须留空：客户端按 trigger_key 去重，跟消息行同键会被当成重复
     * 直接消费掉，根本走不到写动态那段。raw_text 只是占位（列是 NOT NULL），
     * 客户端认 meta.kind 后就短路了，不会生成聊天消息。
     */
    const writeShortcutDeliveryDiagnostic = async () => {
      if (!shortcutDeliveryError) return;
      await rest("push_outbox", {
        method: "POST",
        body: JSON.stringify([{
          id: `out_${crypto.randomUUID()}`,
          user_id: job.user_id,
          job_id: job.id,
          session_id: payload.merge?.sessionId ?? null,
          trigger_key: null,
          raw_text: shortcutDeliveryError,
          meta: { kind: "shortcut_delivery_error", shortcutDeliveryError },
        }]),
      }).catch(() => undefined);
    };

    const deliverDeferredShortcut = async () => {
      // 邮件命令绝不能落到下面的 shortcut-deliver：本网关只发 Web Push，
      // 邮件模式在那边是 409。这里改请站点代发。
      if (deferredShortcutEmail) {
        const pending = deferredShortcutEmail;
        deferredShortcutEmail = null;
        shortcutActionNote += noteShortcutDelivery(pending.actionName, await deliverShortcutEmailViaSite(pending));
        await progress(shortcutActionNote);
        return;
      }
      if (!deferredShortcutCommandId) return;
      const commandId = deferredShortcutCommandId;
      const actionName = deferredShortcutActionName || "快捷动作";
      deferredShortcutCommandId = "";
      deferredShortcutActionName = "";
      try {
        const response = await fetch(`${supabaseUrl}/functions/v1/ai-phone-push?action=shortcut-deliver`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-ai-phone-service-key": serviceKey,
            "x-ai-phone-origin": siteOrigin,
          },
          body: JSON.stringify({ commandId }),
        });
        const data = await response.json().catch(() => ({})) as { ok?: boolean; delivered?: boolean; error?: string };
        const delivered = response.ok && data.ok === true && data.delivered === true;
        shortcutActionNote += delivered
          ? ", shortcut delivered after first reply"
          : noteShortcutDelivery(actionName, `, shortcut delivery failed: ${String(data.error || response.status).slice(0, 80)}`);
        await progress(shortcutActionNote);
      } catch (error) {
        shortcutActionNote += noteShortcutDelivery(actionName, `, shortcut delivery failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 80)}`);
        await progress(shortcutActionNote);
      }
    };
    // shortcut_resume 已经是一次动作结果后的第二轮，禁止它再次解析动作标记，
    // 避免模型不守"不要重复执行"提示时形成递归快捷动作。
    if (!payload.shortcut) {
      const markerMatch = rawText.match(SHORTCUT_MARKER_RE);
      if (markerMatch) {
        const markerText = markerMatch[0];
        // 标记在剥离后正文中的原始位置：对前缀做同一套清洗后取长度（尾部 trim 不影响前缀）
        const cleanedPrefix = rawText.slice(0, markerMatch.index ?? 0)
          .replace(SHORTCUT_MARKER_STRIP_RE, "")
          .replace(/\n{3,}/g, "\n\n")
          .replace(/^\s+/, "");
        rawText = rawText.replace(SHORTCUT_MARKER_STRIP_RE, "").replace(/\n{3,}/g, "\n\n").trim();
        if (!rawText) rawText = "……";
        const markerInsertAt = Math.min(cleanedPrefix.length, rawText.length);
        const wanted = markerMatch[1].trim();
        const wantedArgs = parseShortcutMarkerArgs(markerMatch[2]);
        try {
          const catalogResponse = await rest(
            `push_bridge_config?user_id=eq.${encodeURIComponent(job.user_id)}&select=shortcut_actions&limit=1`,
          );
          const catalogRows = catalogResponse.ok ? await catalogResponse.json() as { shortcut_actions?: unknown }[] : [];
          const catalog = Array.isArray(catalogRows[0]?.shortcut_actions)
            ? catalogRows[0].shortcut_actions as Array<Record<string, unknown>>
            : [];
          const action = catalog.find(entry => String(entry.name ?? "") === wanted);
          if (action) {
            const resultMode = String(action.resultMode ?? "none");
            // 目录里没有 deliveryMode 的是同步过来的老快照（该字段是后加的）。
            // 退回推送仍然能用（只是要对方点一下通知，而不是自动执行），比不投递好；
            // 但要在任务日志里留痕，否则「提示词说自动执行、实际弹了通知」查不出原因。
            // 用户改动作或下一轮桥同步时目录会补上这个字段，属自愈。
            const catalogHasDeliveryMode = typeof action.deliveryMode === "string";
            const deliveryMode = String(action.deliveryMode ?? "push") === "email" ? "email" : "push";
            if (!catalogHasDeliveryMode) shortcutActionNote += ", catalog missing deliveryMode (fell back to push)";
            const continuation = payload.shortcutContinuation;
            const canContinue = resultMode !== "none"
              && Boolean(continuation?.request && continuation.replyMarker && continuation.resultMarker);
            const createResponse = await fetch(`${supabaseUrl}/functions/v1/ai-phone-push?action=shortcut-create`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-ai-phone-service-key": serviceKey,
                "x-ai-phone-origin": siteOrigin,
              },
              body: JSON.stringify({
                actionId: String(action.actionId ?? ""),
                actionName: String(action.name ?? ""),
                shortcutName: String(action.shortcutName ?? ""),
                arguments: wantedArgs,
                resultMode,
                deliveryMode,
                expiresInSeconds: Number(action.expiresInSeconds) || undefined,
                deferDelivery: canContinue,
              }),
            });
            const createData = await createResponse.json().catch(() => ({})) as {
              ok?: boolean;
              command?: { id?: string };
              resultUrl?: string;
            };
            shortcutActionNote = createResponse.ok && createData.ok
              ? `shortcut sent: ${wanted}`
              : `shortcut failed: http ${createResponse.status}`;
            if (createResponse.ok && createData.ok) {
              executedShortcutMarker = { text: markerText, insertAt: markerInsertAt, name: wanted };
            }

            // 邮件模式：个人云没有发信服务（RESEND_API_KEY 是站点的环境变量），
            // 请站点凭 site_bridge_token 代发那封信。命令行与结果回传仍留在本项目。
            // 有续跑的动作等续跑任务挂稳、首条回复送达之后再发（与推送模式同序），
            // 见下方 armed.ok 分支；这里只处理不回传结果、可以立刻触发的动作。
            const emailDelivery: DeferredShortcutEmail = {
              userId: job.user_id,
              commandId: String(createData.command?.id || ""),
              resultUrl: String(createData.resultUrl || ""),
              actionId: String(action.actionId ?? ""),
              actionName: String(action.name ?? ""),
              args: wantedArgs,
            };
            if (createResponse.ok && createData.ok && deliveryMode === "email" && !canContinue) {
              shortcutActionNote += noteShortcutDelivery(
                emailDelivery.actionName,
                await deliverShortcutEmailViaSite(emailDelivery),
              );
            }

            // 需回传结果的动作：武装 shortcut_resume 续跑任务——把刚生成的
            // 回复代入续跑快照的回复占位；结果回传后由本函数把结果代入生成下一轮。
            const commandId = String(createData.command?.id || "");
            if (createResponse.ok && createData.ok && canContinue && commandId && continuation) {
              try {
                const contRequest = JSON.parse(JSON.stringify(continuation.request)) as JobPayload["request"];
                replaceMarker(contRequest.body, continuation.replyMarker, rawText);
                const isImage = resultMode === "image";
                // 识图关着就不送图：送了轻则被模型忽略，重则接口直接 400 让整个
                // 第二轮失败（角色说了"我去看一眼"然后没有下文）。图片位改放一句
                // 说明，OCR 之类的附带文字仍照常经 resultMarker 抵达。
                const canSendImage = isImage && continuation.visionEnabled !== false;
                if (!canSendImage && continuation.imageMarker) {
                  replaceMarker(
                    contRequest.body,
                    continuation.imageMarker,
                    isImage ? SHORTCUT_VISION_OFF_NOTE : "（该动作没有图片回传）",
                  );
                }
                const expiresIn = Math.max(30, Math.min(900, Number(action.expiresInSeconds) || 120));
                const contPayload = {
                  request: contRequest,
                  shortcut: {
                    commandId,
                    actionName: String(action.name ?? "快捷动作"),
                    resultMode,
                    resultMarker: continuation.resultMarker,
                    ...(canSendImage && continuation.imageMarker ? { imageMarker: continuation.imageMarker } : {}),
                    style: "text",
                  },
                  notify: payload.notify,
                  merge: { ...(payload.merge ?? {}), shortcutCommandId: commandId },
                };
                const triggerKey = `shortcut:${commandId}`;
                await rest(
                  `push_jobs?user_id=eq.${encodeURIComponent(job.user_id)}&trigger_key=eq.${encodeURIComponent(triggerKey)}`,
                  { method: "DELETE" },
                ).catch(() => undefined);
                const armed = await rest("push_jobs", {
                  method: "POST",
                  body: JSON.stringify([{
                    id: `job_${crypto.randomUUID()}`,
                    user_id: job.user_id,
                    trigger_key: triggerKey,
                    kind: "shortcut_resume",
                    execute_at: new Date(Date.now() + (expiresIn + 90) * 1000).toISOString(),
                    status: "pending",
                    result_note: "cloud_shortcut_resume",
                    payload: await encryptJobPayload(JSON.stringify(contPayload), payloadKey),
                  }]),
                });
                await armed.text().catch(() => "");
                // 挂载成功与否都要把命令投递出去——命令已经以 deferDelivery 建好，
                // 不投递它就只会静默过期：角色说了"我去看一下"，用户手机什么都收不到。
                // 挂载失败时降级为"没有第二轮"，动作照跑，只是结果不会自动交回角色。
                if (deliveryMode === "email") {
                  deferredShortcutEmail = emailDelivery;
                } else {
                  deferredShortcutCommandId = commandId;
                  deferredShortcutActionName = emailDelivery.actionName;
                }
                shortcutActionNote += armed.ok
                  ? ", continuation armed"
                  : ", continuation arm failed (degraded to one-shot)";
              } catch {
                if (deliveryMode === "email") {
                  deferredShortcutEmail = emailDelivery;
                } else {
                  deferredShortcutCommandId = commandId;
                  deferredShortcutActionName = emailDelivery.actionName;
                }
                shortcutActionNote += ", continuation arm failed (degraded to one-shot)";
              }
            }
          } else {
            shortcutActionNote = `shortcut unknown: ${wanted}`;
          }
        } catch {
          shortcutActionNote = "shortcut catalog unavailable";
        }
      }
    } else {
      // 结果续跑即使被模型诱导再次输出动作标记，也只剥离控制文本，不执行。
      rawText = rawText.replace(/【快捷动作[：:][^】\n]{1,60}】/g, "").replace(/\n{3,}/g, "\n\n").trim();
      if (!rawText) rawText = "……";
    }
    if (shortcutActionNote) await progress(shortcutActionNote);

    // ── 离线改送微信：普通任务由 AI 首行【发到微信】选择；真实微信快捷动作
    // 的结果续跑使用 force，保证第二轮无需模型再次决定渠道也回到同一 bot。 ──
    const WEIXIN_MARKER = "【发到微信】";
    let deliveredViaWeixin = false;
    {
      const head = rawText.slice(0, 200);
      const markerAt = head.indexOf(WEIXIN_MARKER);
      const forceWeixin = payload.weixin?.force === true;
      if (markerAt >= 0 || forceWeixin) {
        if (markerAt >= 0) {
          rawText = (rawText.slice(0, markerAt) + rawText.slice(markerAt + WEIXIN_MARKER.length)).trim();
          if (!rawText) rawText = "……";
          // 微信标记被剥掉后，快捷动作标记的还原位置要跟着前移（消费端还会钳位兜底）
          if (executedShortcutMarker && markerAt < executedShortcutMarker.insertAt) {
            executedShortcutMarker.insertAt = Math.max(0, executedShortcutMarker.insertAt - WEIXIN_MARKER.length);
          }
        }
        const weixinBotId = typeof payload.weixin?.botId === "string" ? payload.weixin.botId : "";
        if (!weixinBotId) await progress(`${forceWeixin ? "forced weixin" : "weixin marker"} but no bot in snapshot`);
        if (weixinBotId) {
          try {
            const secretResponse = await fetch(
              `${supabaseUrl}/storage/v1/object/ai-phone-backup/weixin-cloud/cron-secret.json`,
              { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } },
            );
            const secret = secretResponse.ok
              ? String(((await secretResponse.json().catch(() => ({}))) as { token?: unknown }).token || "")
              : "";
            if (secret) {
              const sendResponse = await fetch(`${supabaseUrl}/functions/v1/weixin-assistant`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  action: "send-text",
                  token: secret,
                  bot: weixinBotId,
                  text: rawText,
                  ...(typeof payload.merge?.replyAfterLocalMessageId === "string"
                    && typeof payload.merge?.replyAfterCreatedAt === "string"
                    ? {
                        replyAfterLocalMessageId: payload.merge.replyAfterLocalMessageId,
                        replyAfterCreatedAt: payload.merge.replyAfterCreatedAt,
                      }
                    : {}),
                }),
              });
              const sendData = await sendResponse.json().catch(() => ({})) as { ok?: boolean; error?: string };
              deliveredViaWeixin = sendResponse.ok && sendData.ok === true;
              await progress(deliveredViaWeixin
                ? "delivered via weixin"
                : `weixin send failed: ${String(sendData.error || sendResponse.status).slice(0, 120)}`);
            } else {
              await progress("weixin secret missing");
            }
          } catch (err) {
            await progress(`weixin send failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`);
          }
        }
      }
    }
    if (deliveredViaWeixin) {
      if (shortcutStoragePath) {
        await fetch(`${supabaseUrl}/storage/v1/object/shortcut-command-media/${shortcutStoragePath}`, {
          method: "DELETE",
          headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
        }).catch(() => undefined);
      }
      await deliverDeferredShortcut();
      await writeShortcutDeliveryDiagnostic();
      await finish("done", `sent via weixin${shortcutActionNote ? `, ${shortcutActionNote}` : ""}`);
      return;
    }

    await progress(`llm ok, ${rawText.length} chars${deliverAsCall ? ", call" : ""}`);
    const outboxResponse = await rest("push_outbox", {
      method: "POST",
      body: JSON.stringify([{
        id: `out_${crypto.randomUUID()}`,
        user_id: job.user_id,
        job_id: job.id,
        session_id: payload.merge?.sessionId ?? null,
        trigger_key: job.trigger_key,
        raw_text: rawText,
        meta: {
          ...(payload.merge ?? {}),
          pushGenerated: true,
          ...(executedShortcutMarker ? { shortcutMarker: executedShortcutMarker } : {}),
        },
      }]),
    });
    if (!outboxResponse.ok) {
      const detail = await outboxResponse.text().catch(() => "");
      if (isLifeSceneJob) await writeLifeDiagnostic(
        "life_outbox_write_failed",
        `AI 已生成内容，但生活消息写入 push_outbox 失败：${detail.slice(0, 220) || outboxResponse.status}`,
        "检查 push_outbox 表结构、service-role 权限和 Supabase 日志；修复后等待云端任务重试。",
      ).catch(() => undefined);
      await finish("failed", `outbox write failed: ${detail.slice(0, 180) || outboxResponse.status}`);
      return;
    }
    await writeLifeTraceEvent("消息已写入回传箱", "life_outbox_committed", "AI 结果已成功持久化到 push_outbox，开始通知投递。");
    await progress("outbox written, pushing");

    // Close the remaining cancellation window between outbox persistence and delivery.
    // If the job was cancelled after the row was written, remove the undelivered row
    // before returning so the client cannot merge a superseded reply later.
    if (await isCancelled()) {
      await rest(`push_outbox?job_id=eq.${encodeURIComponent(job.id)}`, { method: "DELETE" }).catch(() => undefined);
      return;
    }

    if (shortcutStoragePath) {
      await fetch(`${supabaseUrl}/storage/v1/object/shortcut-command-media/${shortcutStoragePath}`, {
        method: "DELETE",
        headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
      }).catch(() => undefined);
    }

    const vapidResponse = await rest("push_server_config?id=eq.main&select=vapid_public_key,vapid_private_key&limit=1");
    const vapidRows = vapidResponse.ok ? await vapidResponse.json() as { vapid_public_key: string; vapid_private_key: string }[] : [];
    const vapidRow = vapidRows[0];
    let pushed = 0;
    const pushErrors: string[] = [];
    // 安卓壳（FloatShell App）的合成订阅（endpoint 以 shell: 开头）不走 Web Push，
    // 改由 Supabase Realtime 广播送达壳内长连接。
    const webSubs = subs.filter(sub => !sub.endpoint.startsWith("shell:"));
    // 壳订阅由站点按站点账号 id 注册（单机自部署下是 local_user），而个人云的任务
    // 一律挂在 OWNER_ID(owner) 下——按 job.user_id 过滤永远取不到壳那行，
    // hasShellSub 恒为 false，下面的广播整段被跳过：消息生成成功、写得进 outbox，
    // 却永远弹不出通知。壳订阅本就只属于本项目唯一的主人，按 endpoint 前缀单独取，
    // 不掺 user_id；topic 也改用 endpoint 里带的站点 id，与壳实际订阅的频道一致。
    const shellSubsResponse = await rest("push_subscriptions?endpoint=like.shell:*&select=endpoint&limit=50");
    const shellTopics = (shellSubsResponse.ok
      ? await shellSubsResponse.json() as { endpoint: string }[]
      : [])
      .map(sub => String(sub.endpoint || "").slice("shell:".length).trim())
      .filter(Boolean)
      .map(userId => `shellpush:${userId}`);
    const hasShellSub = shellTopics.length > 0;
    const vapid = vapidRow
      ? { publicKey: vapidRow.vapid_public_key, privateKey: vapidRow.vapid_private_key, subject: siteOrigin || "mailto:push@ai-phone.local" }
      : null;
    if (!vapid && webSubs.length > 0) pushErrors.push("no vapid config");
    const title = payload.notify?.title || "小手机";
    const isLifeSceneNotification = Boolean(payload.merge?.lifeScene);
    const callSessionId = !isLifeSceneNotification && typeof payload.merge?.sessionId === "string" ? payload.merge.sessionId : "";
    // Life-scene notifications return to the life page, not the underlying online chat session.
    const targetUrl = deliverAsCall && callSessionId
      ? `/?ring=${encodeURIComponent(callSessionId)}&rt=${Date.now()}`
      : (isLifeSceneNotification ? "/life" : (payload.notify?.url || "/"));
    const lifeSceneOutput = isLifeSceneNotification ? parseLifeSceneOutput(rawText) : null;
    const lifeScenePreview = lifeSceneOutput
      ? [lifeSceneOutput.action, ...lifeSceneOutput.dialogues].filter(Boolean).join("\n\n")
      : rawText;
    // 生活现场一轮就是一条通知；不能把 JSON 或长文本按句子拆成多条推送。
    let parts = deliverAsCall
      ? ["来电话了…"]
      : isLifeSceneNotification && lifeScenePreview.trim()
        ? [lifeScenePreview.trim()]
        : splitResponseForPushPreview(lifeScenePreview).slice(0, 6);
    if (parts.length === 0) parts = ["发来一条消息"];

    // Notification setup may take additional time after outbox persistence. Check once
    // more immediately before the first push to narrow the stale-notification race.
    if (await isCancelled()) {
      await rest(`push_outbox?job_id=eq.${encodeURIComponent(job.id)}`, { method: "DELETE" }).catch(() => undefined);
      return;
    }

    for (let index = 0; index < parts.length; index += 1) {
      if (index > 0) await sleep(500);
      // 单条截断从 80 放宽到 200：分条规则与聊天记录同口径（都按双空行拆），
      // 一一对应才是「同步」；真正让两处看起来不一致的是截断——过去稍长的消息
      // 在通知里只剩开头一句，聊天里却是完整的。正常聊天单条远不到 200 字，
      // 几乎不会触发截断。
      const partBody = parts[index].slice(0, 200);
      const message = JSON.stringify({
        type: deliverAsCall ? "incoming_call" : "chat_outbox",
        title: deliverAsCall ? `📞 ${title}` : title,
        body: partBody,
        tag: `${job.id}-${index}`,
        url: targetUrl,
        ...(deliverAsCall ? { sessionId: callSessionId, callTs: Date.now() } : {}),
      });
      if (vapid) {
        for (const sub of webSubs) {
          try {
            const status = await sendWebPushRaw(sub, message, vapid, 3600);
            if (status === 404 || status === 410) {
              await rest(`push_subscriptions?endpoint=eq.${encodeURIComponent(sub.endpoint)}`, { method: "DELETE" }).catch(() => undefined);
            } else if (status >= 400) {
              pushErrors.push(`http ${status}`);
            } else {
              pushed += 1;
            }
          } catch (err) {
            pushErrors.push((err instanceof Error ? err.message : String(err)).slice(0, 80));
          }
        }
      }
      if (hasShellSub) {
        try {
          const response = await fetch(`${supabaseUrl}/realtime/v1/api/broadcast`, {
            method: "POST",
            headers: restHeaders,
            body: JSON.stringify({
              messages: shellTopics.map(topic => ({
                topic,
                event: "notify",
                payload: {
                  title: deliverAsCall ? `📞 ${title}` : title,
                  body: partBody,
                  url: targetUrl,
                  // 老壳不认识这些字段 → 照常显示普通通知，自然向下兼容。
                  // sessionId 让壳点击通知直达对应会话（普通消息原先没有，点开只回桌面）；
                  // avatar 是角色头像（data URL 或直链），有就当通知大图标，没有壳用默认图。
                  // Life-scene notifications need the chat session ID only for the native quick-reply action; taps still open /life.
                  ...(isLifeSceneJob && typeof payload.merge?.sessionId === "string"
                    ? { sessionId: payload.merge.sessionId }
                    : callSessionId ? { sessionId: callSessionId } : {}),
                  ...(typeof payload.notify?.avatar === "string" && payload.notify.avatar
                    ? { avatar: payload.notify.avatar }
                    : {}),
                  ...(isLifeSceneJob ? {
                    kind: "life_scene",
                    sceneId: String(payload.merge?.lifeScene?.sceneId ?? ""),
                    characterId: String(payload.merge?.lifeScene?.characterId ?? ""),
                    characterName: String(payload.merge?.lifeScene?.characterName ?? title),
                    actionText: lifeSceneOutput?.action ?? "",
                    dialogueText: lifeSceneOutput?.dialogues[0] ?? "",
                  } : {}),
                  ...(deliverAsCall ? { kind: "call", characterName: title, callTs: Date.now() } : {}),
                },
              })),
            }),
          });
          await response.text().catch(() => undefined);
          if (response.ok) pushed += 1;
          else pushErrors.push(`shell http ${response.status}`);
        } catch (err) {
          pushErrors.push(`shell ${(err instanceof Error ? err.message : String(err)).slice(0, 60)}`);
        }
      }
      await progress(`pushed ${index + 1}/${parts.length}${pushErrors.length ? `, errors: ${pushErrors[0]}` : ""}`);
    }

    if (isLifeSceneJob && pushErrors.length) {
      await writeLifeDiagnostic(
        "life_notification_delivery_failed",
        `生活消息已写入云端，但有通知通道投递失败：${pushErrors.slice(0, 3).join(" | ")}`,
        "检查 Web Push 订阅是否过期、VAPID 配置及 Android Realtime 广播权限；消息仍保留在 push_outbox，可在客户端同步时取回。",
      ).catch(() => undefined);
    } else if (isLifeSceneJob && pushed > 0) {
      await rest(`life_schedule_diagnostics?id=eq.${encodeURIComponent(`life-scheduler:${job.user_id}:life_notification_delivery_failed`)}`, {
        method: "PATCH", body: JSON.stringify({ resolved_at: new Date().toISOString(), updated_at: new Date().toISOString() }),
      }).catch(() => undefined);
    }

    // 第一轮正文已经落库并完成推送后，再发"运行快捷指令"通知。用户看到的
    // 顺序稳定为：角色先说话 → 运行动作 → 结果回来后角色再说话。
    await deliverDeferredShortcut();

    await writeShortcutDeliveryDiagnostic();

    // 冷场重连的下一发：连发上限内自动排队（用户回来后客户端会撤销并按新周期重挂）
    // 用户已撤销这条链时绝不再续排——否则规则删了，新单还会源源不断地冒出来。
    if (await isCancelled()) {
      await finish("done", `generated, pushed ${pushed}, cancelled before repeat`);
      return;
    }
    const idleRepeat = payload.merge?.idleRepeat as
      | { intervalMs?: number; remaining?: number; quietWin?: { startMin: number; endMin: number; tzOffsetMin: number } | null }
      | undefined;
    if (!payload.merge?.lifeScene && idleRepeat && Number(idleRepeat.remaining) > 0 && Number(idleRepeat.intervalMs) > 0) {
      const intervalMs = Number(idleRepeat.intervalMs);
      let nextFire = Date.now() + intervalMs;
      // 落在安静时段内则顺延到时段结束
      const quiet = idleRepeat.quietWin;
      if (quiet && Number.isFinite(quiet.startMin) && Number.isFinite(quiet.endMin)) {
        const localMinutes = (Math.floor(nextFire / 60000) + quiet.tzOffsetMin) % 1440;
        const inQuiet = quiet.startMin < quiet.endMin
          ? localMinutes >= quiet.startMin && localMinutes < quiet.endMin
          : localMinutes >= quiet.startMin || localMinutes < quiet.endMin;
        if (inQuiet) {
          const untilEnd = (quiet.endMin - localMinutes + 1440) % 1440;
          nextFire += untilEnd * 60000;
        }
      }
      const nextMerge = {
        ...payload.merge,
        armAt: new Date(nextFire).toISOString(),
        idleReconnect: { ...(payload.merge?.idleReconnect as Record<string, unknown> ?? {}), firedAt: nextFire },
        idleRepeat: Number(idleRepeat.remaining) - 1 > 0
          ? { ...idleRepeat, remaining: Number(idleRepeat.remaining) - 1 }
          : undefined,
      };
      const nextPayload = { ...payload, merge: nextMerge };
      const nextTriggerKey = `${job.trigger_key}+`;
      await rest("push_jobs", {
        method: "POST",
        body: JSON.stringify([{
          id: `job_${crypto.randomUUID()}`,
          user_id: job.user_id,
          trigger_key: nextTriggerKey,
          kind: "timed_task",
          execute_at: new Date(nextFire + 15_000).toISOString(),
          status: "pending",
          payload: await encryptPayload(JSON.stringify(nextPayload), payloadKey),
        }]),
      }).catch(() => undefined);
      // 同规则去重（服务端兜底）：冷场重连的下一发既可能由这里续排，也可能由
      // 客户端重挂（切后台/回前台都会重新挂单）。两边并行时旧链不会消失——
      // 曾出现同一条「长时间没消息」规则 2 分半内跑出 6 单（:0 / :0+ / :0++ /
      // :1 / :1+ / :2），用户被连弹好几条通知。客户端虽有延迟清理，但依赖
      // 页面还活着，App 被杀或长时间后台时根本不执行。
      // 这里以规则为界清掉其它还挂着的 pending，只留刚挂上的这一单。
      // 仅在本链还会继续（nextMerge.idleRepeat 仍在）时清理：若是最后一发，
      // 服务端链到此结束，此时再删客户端的单会让这条规则彻底没有后续。
      // trigger_key 形如 idle:<ruleId>:<n>，ruleId 内不含冒号，取最后一个冒号及之前即前缀。
      if (nextMerge.idleRepeat && job.trigger_key.startsWith("idle:")) {
        const rulePrefix = job.trigger_key.slice(0, job.trigger_key.lastIndexOf(":") + 1);
        if (rulePrefix.length > "idle:".length) {
          await rest(
            `push_jobs?user_id=eq.${encodeURIComponent(job.user_id)}`
            + `&trigger_key=like.${encodeURIComponent(`${rulePrefix}%`)}`
            + `&trigger_key=neq.${encodeURIComponent(nextTriggerKey)}`
            + "&status=eq.pending",
            { method: "DELETE" },
          ).catch(() => undefined);
        }
      }
    }

    await writeLifeTraceEvent("通知投递结束", pushErrors.length ? "life_delivery_partial_or_failed" : "life_delivery_completed", `通知通道成功计数 ${pushed}；失败数 ${pushErrors.length}；${pushErrors.slice(0, 3).join(" | ") || "无投递错误"}`, pushErrors.length ? "warning" : "info");
    await finish("done", `generated, pushed ${pushed}${shortcutActionNote ? `, ${shortcutActionNote}` : ""}${pushErrors.length ? `, errors: ${pushErrors.slice(0, 3).join(" | ")}` : ""}`);
  } catch (err) {
    await finish("failed", err instanceof Error ? err.message : String(err));
  }
  };

  const work = runJob();
  const edgeRuntime = (globalThis as { EdgeRuntime?: { waitUntil?: (promise: Promise<unknown>) => void } }).EdgeRuntime;
  if (edgeRuntime?.waitUntil) edgeRuntime.waitUntil(work);
  else await work;
  return new Response("accepted", { status: 200 });
});
