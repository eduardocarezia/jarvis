// UI language (pt-BR default + en) for the Jarvis sidecar: persisted in settings.json as `uiLang`,
// exposed to Panel, Onboarding, Desktop Overlay, tray menu, Gemini Live guidance, and Classic system prompt.
export const UI_LANGS = ['pt-BR', 'en'];
export const DEFAULT_UI_LANG = 'pt-BR';

/** Active UI language from config; anything other than 'en' defaults to 'pt-BR'. */
export const uiLangOf = (config) => (config?.uiLang === 'en' ? 'en' : DEFAULT_UI_LANG);

/** Sets config.uiLang when `lang` is a supported UI language; false (unchanged) otherwise. */
export function setUiLang(config, lang) {
  if (!config || typeof config !== 'object' || !UI_LANGS.includes(lang)) return false;
  config.uiLang = lang;
  return true;
}

const fmt = (template, vars) => {
  if (template == null) return '';
  const s = String(template);
  if (!vars || typeof vars !== 'object') return s;
  return s.replace(/\{([a-zA-Z0-9_]+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) && vars[k] != null ? String(vars[k]) : m));
};

const DICT = {
  en: {
    // Tray menu
    'menu.openPanel': 'Open Panel…',
    'menu.liveStart': 'Start Gemini Live',
    'menu.liveStop': 'End Live',
    'menu.show': 'Show {name}',
    'menu.ask': 'Ask {name}…',
    'menu.snap': 'Ask About an Area…',
    'menu.stop': 'Stop',
    'menu.diagnostics': 'Save Diagnostics…',
    'menu.getUpdate': 'Get Jarvis {version}…',
    'menu.installingUpdate': 'Installing {version}…',
    'menu.installUpdate': 'Install Update {version} and Restart',
    'menu.quit': 'Quit Jarvis',

    // Status
    'status.thinking': 'Thinking',
    'status.ready': 'Ready',
    'status.notSignedIn': 'Not signed in',
    'status.signingInTo': 'Signing in to {provider}',

    // Live mode hints & errors
    'live.connecting': 'Live · Connecting…',
    'live.listening': 'Live · Listening…',
    'live.hangUpHint': 'tap {keys} or Esc to hang up',
    'live.switchToClassic': 'Switch to Classic',
    'live.notNow': 'Not now',
    'live.err.key': 'Live mode needs a Gemini key. Add one on the Speaking page in Settings, or switch to Classic.',
    'live.err.quota': 'Gemini Live is out of quota for now. Switch to Classic to keep talking?',
    'live.err.network': "I couldn't reach Gemini Live. Check the internet, or switch to Classic.",
    'live.err.dropped': 'The Live call dropped. Switch to Classic to keep talking?',
    'live.err.mic': "I can't use the microphone for the Live call. Switch to Classic?",
    'live.err.mic_permission': "macOS isn't letting me use the microphone for the Live call. Turn on Jarvis in the Privacy settings I just opened, or switch to Classic.",

    // Common sidecar prompts, spoken samples & notices
    'ask.placeholder': 'Ask me anything…',
    'say.sample': 'This is how I sound.',
    'say.newVoice': 'This is my new voice.',
    'say.voiceOn': 'Voice is on. This is how I sound.',
    'say.voiceOnFishFree': "Voice is on, on Fish Audio's free model since the account has no credit.",
    'say.textOnly': 'Text only from now on.',
    'say.studioReady': 'VoiceStudio is ready. Turn on Voice and text to hear it.',
    'say.localVoiceProblem': "{message} Replies are text until then; I won't switch to a paid voice on my own.",
    'say.voiceProblemKey': "My {name} key isn't working, so replies are text for now.",
    'say.voiceProblemWhy': "My voice isn't working right now: {why}. Replies are text for now.",
    'say.voiceProblemGeneric': "My voice isn't working right now, so replies are text for now.",
    'say.freshStart': 'Fresh start. What are we doing?',
    'say.actionsOn': 'File edits and commands are on. I promise to be careful.',
    'say.actionsOff': 'File edits and commands are off. Hands to myself!',
    'say.skipAllowOn': "I'll go ahead without asking Allow first. Turn it off any time on the General page.",
    'say.skipAllowOff': "I'll ask before risky steps again.",
    'say.liteOn': "Lite mode on. I'll stick to talking, your list, opening things and web search.",
    'say.liteOff': "Lite mode off. Everything's back on.",
    'say.stopping': 'Okay, stopping.',
    'say.shortcutTaken': 'Another app already uses that shortcut. Try a different one.',
    'say.stalled': '{who} stopped answering for two minutes, so I gave up on that one. Ask me again?',
    'say.signInFirst': 'Sign in to an AI provider first: I opened the Model page for you. Then ask me again!',
    'say.openingSignin': 'Opening {provider} in your browser. Sign in there!',
    'say.signedIn': "Signed in to {provider}. Let's go!",
    'say.providerConnected': 'Got it. {provider} is connected.',
    'say.providerRemoved': '{label} is removed.',
    'say.providerRemoveFailed': "I couldn't remove {label}. Try again in a moment.",
    'say.voiceKeyRemoveFail': "I couldn't remove the key{where}. Try again in a moment.",
    'say.voiceKeyRemoved': '{name} key removed.',
    'say.voiceKeyRemovedShared': "{name} key removed. I'll use the Gemini key from the Model page.",
    'say.voiceKeyRemovedText': '{name} key removed. Replies are text only.',
    'say.loginApproval': 'macOS wants your OK first: System Settings → General → Login Items, then switch Jarvis on.',
    'say.updatesOff': 'Updates are off in this build.',
    'say.upToDate': "You're up to date ({version}).",
    'say.updateOutPage': "Jarvis {version} is out. Pick Get Jarvis {version} in my {tray} icon's menu for the download page.",
    'say.updateReady': "Jarvis {version} is ready. {how} and pick Install and Restart. I'll be right back.",
    'say.updatePage': 'I opened the download page for Jarvis {version}. Install it the way you installed me.',
    'say.updateDownloading': 'Downloading Jarvis {version}…',
    'say.updateInstalled': 'Installed {version}. Restarting!',
    'say.focusEnded': 'Focus block ended. Nice work.',
    'say.diagnosticsBuilding': 'Putting together a diagnostics file…',
    'say.diagnosticsSaved': 'Saved {file} in {where}. Attach it to an issue at github.com/EricTechPro/jarvis/issues, or send it to whoever is helping you.',
    'say.voiceReady': 'My voice is ready. {how} to talk to me.',
    'say.voiceDlFail': "I couldn't download my voice. {error}",
    'say.voiceDlProgress': 'Still downloading my voice: {pct}% done.',
    'say.voiceDlStart': "Downloading my voice ({size}, just this once). I'll tell you when it's ready.",
    'say.micPermWin': 'Windows is blocking the microphone. In the Privacy settings I just opened, turn on microphone access and "Let desktop apps access your microphone".',
    'say.micPermMac': 'I need access to {what} to hear you. Turn on Jarvis in the Privacy settings I just opened.',
    'say.nothingHeardSpoke': "I heard you but couldn't make out the words. Try again a little closer to the mic?",
    'say.nothingHeardSilent': "I didn't hear anything. {how}.",
    'say.dictationOff': 'This version of macOS needs Dictation on for me to hear you. Turn it on in the Keyboard settings I just opened.',
    'say.voiceOff': 'Voice is off. Switch it on on the Listening page in {panel}.',
    'say.voiceTurnedOn': 'Voice is on. {how} to talk to me.',
    'say.voiceTurnedOff': 'Voice is off. You can still ask me from my {tray} icon.',
    'say.forgotAllOne': 'Done. I forgot 1 thing about you.',
    'say.forgotAllMany': 'Done. I forgot {n} things about you.',
    'say.doneNext': 'Done: {text}. See you again {when}!',
    'say.doneNice': "Done: {text}. That's what I'm talking about!",
    'say.heavyJobs': 'Heavy jobs will use {model}.',
    'say.switchedModel': 'Switched to {model}.',
    'say.switchedModelSmall': 'Switched to {model}. It looks like a small model, so Lite mode may suit it better: switch it on on the Model page.',
    'say.mcpOpening': "Opening {name}'s sign-in in your browser.",
    'say.mcpConnected': '{name} is connected.',
    'say.mcpFailed': "{name}'s sign-in didn't finish: {error}",
    'say.distractionsSetOne': "Got it: 1 thing I'll keep you away from.",
    'say.distractionsSetMany': "Got it: {n} things I'll keep you away from.",
    'say.distractionsReset': 'Back to my usual list.',
    'say.syncNeedPath': 'I need a folder path for that.',
    'say.syncKeyFail': "I couldn't save the sync key{where}, so I won't sync. Try again in a moment.",
    'say.syncFailed': "I couldn't sync there: {error}",
    'say.syncStarted': 'Syncing. Set up the same folder on your other computer and your reminders and memory follow you.',
    'say.syncStopped': 'Stopped syncing. Everything stays on this computer, and the folder copy is left as it was.',
    'say.wakeSavedOn': 'Got it. Say "Hey {name}" and I\'m listening.',
    'say.wakeSavedOff': 'Saved. Turn on the wake word, then say "Hey {name}".',
    'say.cardSaved': 'Saved it to {dir} as “{file}”.',
    'say.cardSavedCopied': 'Saved it to {dir} as “{file}”, and copied it.',
    'say.cardSaveFail': "I couldn't save that card as an image.",
    'say.reminder': 'Reminder: {text}',
    'note.forgotOne': 'Forgot 1 thing.',
    'note.forgotMany': 'Forgot {n} things.',
    'note.agyConnectedOne': 'Antigravity connected (v{version} · 1 model).',
    'note.agyConnectedMany': 'Antigravity connected (v{version} · {n} models).',
    'note.agyUnavailable': 'Antigravity CLI is not available.',
    'note.agyTerminal': 'Opened Terminal to sign in to Antigravity. Click Refresh once signed in.',
    'note.langSwitched': 'Language switched to English.',
  },
  'pt-BR': {
    // Tray menu
    'menu.openPanel': 'Abrir Painel…',
    'menu.liveStart': 'Iniciar Gemini Live',
    'menu.liveStop': 'Encerrar Live',
    'menu.show': 'Mostrar {name}',
    'menu.ask': 'Perguntar para {name}…',
    'menu.snap': 'Perguntar sobre uma área…',
    'menu.stop': 'Parar',
    'menu.diagnostics': 'Salvar diagnóstico…',
    'menu.getUpdate': 'Baixar Jarvis {version}…',
    'menu.installingUpdate': 'Instalando {version}…',
    'menu.installUpdate': 'Instalar atualização {version} e reiniciar',
    'menu.quit': 'Sair do Jarvis',

    // Status
    'status.thinking': 'Pensando',
    'status.ready': 'Pronto',
    'status.notSignedIn': 'Desconectado',
    'status.signingInTo': 'Entrando em {provider}',

    // Live mode hints & errors
    'live.connecting': 'Live · Conectando…',
    'live.listening': 'Live · Ouvindo…',
    'live.hangUpHint': 'toque em {keys} ou Esc para encerrar',
    'live.switchToClassic': 'Mudar para o Clássico',
    'live.notNow': 'Agora não',
    'live.err.key': 'O modo Live precisa de uma chave Gemini. Adicione uma na página Fala dos Ajustes ou mude para o Clássico.',
    'live.err.quota': 'O Gemini Live está sem cota por enquanto. Mudar para o Clássico para continuar conversando?',
    'live.err.network': 'Não consegui conectar ao Gemini Live. Verifique sua internet ou mude para o Clássico.',
    'live.err.dropped': 'A chamada Live caiu. Mudar para o Clássico para continuar conversando?',
    'live.err.mic': 'Não consegui usar o microfone na chamada Live. Mudar para o Clássico?',
    'live.err.mic_permission': 'O macOS não está permitindo o uso do microfone na chamada Live. Ative o Jarvis nos ajustes de Privacidade que acabei de abrir ou mude para o Clássico.',

    // Common sidecar prompts, spoken samples & notices
    'ask.placeholder': 'Pergunte qualquer coisa…',
    'say.sample': 'É assim que eu falo.',
    'say.newVoice': 'Essa é minha nova voz.',
    'say.voiceOn': 'Voz ativada. É assim que eu falo.',
    'say.voiceOnFishFree': 'Voz ativada no modelo gratuito do Fish Audio porque a conta está sem créditos.',
    'say.textOnly': 'Só texto a partir de agora.',
    'say.studioReady': 'O VoiceStudio está pronto. Ative Voz e texto para ouvi-lo.',
    'say.localVoiceProblem': '{message} As respostas ficam em texto até lá; não vou trocar para uma voz paga por conta própria.',
    'say.voiceProblemKey': 'Minha chave do {name} não está funcionando, então as respostas ficam em texto por enquanto.',
    'say.voiceProblemWhy': 'Minha voz não está funcionando agora: {why}. As respostas ficam em texto por enquanto.',
    'say.voiceProblemGeneric': 'Minha voz não está funcionando agora, então as respostas ficam em texto por enquanto.',
    'say.freshStart': 'Começando do zero. O que vamos fazer?',
    'say.actionsOn': 'Edição de arquivos e comandos ativados. Prometo tomar cuidado.',
    'say.actionsOff': 'Edição de arquivos e comandos desativados. Sem mexer em nada!',
    'say.skipAllowOn': 'Vou seguir sem pedir permissão antes. Desative quando quiser na aba Geral.',
    'say.skipAllowOff': 'Voltei a pedir permissão antes de ações arriscadas.',
    'say.liteOn': 'Modo leve ativado. Vou focar em conversar, sua lista, abrir links e pesquisar na web.',
    'say.liteOff': 'Modo leve desativado. Tudo de volta ao normal.',
    'say.stopping': 'Beleza, parando.',
    'say.shortcutTaken': 'Outro app já usa esse atalho. Tente outro.',
    'say.stalled': '{who} parou de responder por dois minutos, então desisti dessa. Pode perguntar de novo?',
    'say.signInFirst': 'Entre em um provedor de IA primeiro: abri a aba Modelo para você. Depois pergunte de novo!',
    'say.openingSignin': 'Abrindo {provider} no seu navegador. Entre por lá!',
    'say.signedIn': 'Conectado ao {provider}. Vamos nessa!',
    'say.providerConnected': 'Pronto. {provider} está conectado.',
    'say.providerRemoved': '{label} foi removido.',
    'say.providerRemoveFailed': 'Não consegui remover {label}. Tente de novo em instantes.',
    'say.voiceKeyRemoveFail': 'Não consegui remover a chave{where}. Tente de novo em instantes.',
    'say.voiceKeyRemoved': 'Chave do {name} removida.',
    'say.voiceKeyRemovedShared': 'Chave do {name} removida. Vou usar a chave do Gemini da aba Modelo.',
    'say.voiceKeyRemovedText': 'Chave do {name} removida. As respostas voltam a ser só texto.',
    'say.loginApproval': 'O macOS precisa da sua permissão primeiro: Ajustes do Sistema → Geral → Itens de Início, e ative o Jarvis.',
    'say.updatesOff': 'Atualizações estão desativadas nesta versão.',
    'say.upToDate': 'Você já está na versão mais recente ({version}).',
    'say.updateOutPage': 'O Jarvis {version} saiu. Escolha Baixar Jarvis {version} no menu do meu ícone para abrir o download.',
    'say.updateReady': 'O Jarvis {version} está pronto. {how} e escolha Instalar atualização e reiniciar. Já volto!',
    'say.updatePage': 'Abri a página de download do Jarvis {version}. Instale do mesmo jeito que instalou antes.',
    'say.updateDownloading': 'Baixando Jarvis {version}…',
    'say.updateInstalled': 'Jarvis {version} instalado. Reiniciando!',
    'say.focusEnded': 'Bloco de foco encerrado. Bom trabalho!',
    'say.diagnosticsBuilding': 'Montando o arquivo de diagnóstico…',
    'say.diagnosticsSaved': 'Salvei {file} em {where}. Você pode anexar esse arquivo ao relatar um problema.',
    'say.voiceReady': 'Minha voz está pronta. {how} para falar comigo.',
    'say.voiceDlFail': 'Não consegui baixar minha voz. {error}',
    'say.voiceDlProgress': 'Ainda baixando minha voz: {pct}% concluído.',
    'say.voiceDlStart': 'Baixando minha voz ({size}, só desta vez). Te aviso quando estiver pronta.',
    'say.micPermWin': 'O Windows está bloqueando o microfone. Nos ajustes de Privacidade que abri, ative o acesso ao microfone para apps da área de trabalho.',
    'say.micPermMac': 'Preciso de acesso a {what} para te ouvir. Ative o Jarvis nos ajustes de Privacidade que acabei de abrir.',
    'say.nothingHeardSpoke': 'Eu te ouvi, mas não consegui entender as palavras. Pode tentar um pouco mais perto do microfone?',
    'say.nothingHeardSilent': 'Não ouvi nada. {how}.',
    'say.dictationOff': 'Esta versão do macOS precisa do Ditado ativado para eu te ouvir. Ative nos ajustes de Teclado que acabei de abrir.',
    'say.voiceOff': 'A voz está desligada. Ative na aba Escuta em {panel}.',
    'say.voiceTurnedOn': 'Voz ativada. {how} para falar comigo.',
    'say.voiceTurnedOff': 'Voz desligada. Você ainda pode me chamar pelo meu ícone na {tray}.',
    'say.forgotAllOne': 'Pronto. Esqueci 1 coisa sobre você.',
    'say.forgotAllMany': 'Pronto. Esqueci {n} coisas sobre você.',
    'say.doneNext': 'Concluído: {text}. Nos vemos de novo {when}!',
    'say.doneNice': 'Concluído: {text}. Aí sim!',
    'say.heavyJobs': 'Tarefas pesadas vão usar {model}.',
    'say.switchedModel': 'Trocado para {model}.',
    'say.switchedModelSmall': 'Trocado para {model}. Parece um modelo pequeno, então o Modo leve pode funcionar melhor: ative na aba Modelo.',
    'say.mcpOpening': 'Abrindo o login de {name} no seu navegador.',
    'say.mcpConnected': '{name} conectado.',
    'say.mcpFailed': 'O login de {name} não terminou: {error}',
    'say.distractionsSetOne': 'Combinado: 1 item que vou vigiar no foco.',
    'say.distractionsSetMany': 'Combinado: {n} itens que vou vigiar no foco.',
    'say.distractionsReset': 'Voltei para minha lista padrão.',
    'say.syncNeedPath': 'Preciso do caminho de uma pasta para isso.',
    'say.syncKeyFail': 'Não consegui salvar a chave de sincronização{where}, então não vou sincronizar. Tente de novo em instantes.',
    'say.syncFailed': 'Não consegui sincronizar lá: {error}',
    'say.syncStarted': 'Sincronizando. Configure a mesma pasta no seu outro computador para levar seus lembretes e memórias.',
    'say.syncStopped': 'Sincronização parada. Tudo continua neste computador e a pasta foi mantida como estava.',
    'say.wakeSavedOn': 'Combinado. Diga "Ei {name}" ou "Hey {name}" que eu começo a ouvir.',
    'say.wakeSavedOff': 'Salvo. Ative a palavra de ativação e depois diga "Ei {name}" ou "Hey {name}".',
    'say.cardSaved': 'Salvei em {dir} como “{file}”.',
    'say.cardSavedCopied': 'Salvei em {dir} como “{file}” e copiei.',
    'say.cardSaveFail': 'Não consegui salvar esse cartão como imagem.',
    'say.reminder': 'Lembrete: {text}',
    'note.forgotOne': 'Esqueci 1 coisa.',
    'note.forgotMany': 'Esqueci {n} coisas.',
    'note.agyConnectedOne': 'Antigravity conectado (v{version} · 1 modelo).',
    'note.agyConnectedMany': 'Antigravity conectado (v{version} · {n} modelos).',
    'note.agyUnavailable': 'Antigravity CLI não está disponível.',
    'note.agyTerminal': 'Terminal aberto para entrar no Antigravity. Clique em Atualizar após concluir.',
    'note.langSwitched': 'Idioma alterado para Português (Brasil).',
  },
};

/** Translates a sidecar key for `lang` ('pt-BR' | 'en') with `{var}` interpolation. */
export function sidecarT(lang, key, vars) {
  const code = lang === 'en' ? 'en' : DEFAULT_UI_LANG;
  const table = DICT[code] ?? DICT[DEFAULT_UI_LANG];
  const tpl = Object.prototype.hasOwnProperty.call(table, key)
    ? table[key]
    : Object.prototype.hasOwnProperty.call(DICT.en, key)
      ? DICT.en[key]
      : key;
  return fmt(tpl, vars);
}

/** Language hint appended to Classic system prompt when UI is Brazilian Portuguese and speechLang is auto. */
export function classicLangLine(uiLang, speechLang = 'auto') {
  if (uiLang === 'pt-BR' && (!speechLang || speechLang === 'auto')) {
    return '\nLanguage: reply naturally in Brazilian Portuguese (Português do Brasil) by default, unless the user writes or speaks in another language — then match their language.';
  }
  return '';
}
