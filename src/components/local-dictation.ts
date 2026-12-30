// Only the on-device subset of the experimental Web Speech API is usable here.
type Recognition = {
  processLocally?: boolean;
  lang: string;
  continuous: boolean;
  onresult: (event: { results: ArrayLike<SpeechRecognitionResult> }) => void;
  onerror: () => void;
  onend: () => void;
  start: (track: MediaStreamTrack) => void;
  stop: () => void;
  abort: () => void;
};
type PackOptions = { langs: string[]; processLocally: true; quality: "dictation" };
type RecognitionConstructor = {
  new (): Recognition;
  available?: (options: PackOptions) => Promise<string>;
  install?: (options: PackOptions) => Promise<boolean>;
};

const pack = (): PackOptions => ({
  langs: [navigator.language],
  processLocally: true,
  quality: "dictation",
});

function localSpeech() {
  const browser = window as Window & {
    SpeechRecognition?: RecognitionConstructor;
    webkitSpeechRecognition?: RecognitionConstructor;
  };
  return browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
}

export function canInstallDictation() {
  const Speech = localSpeech();
  return !!(navigator.language && Speech?.available && Speech.install);
}

// Browsers may mask even installed packs until this site asks from a user gesture.
export async function installDictation() {
  try {
    const Speech = localSpeech();
    if (!Speech?.install || !(await Speech.install(pack()))) return false;
    return !!(await prepareLocalDictation());
  } catch {
    return false;
  }
}

export async function prepareLocalDictation() {
  const Speech = localSpeech();
  const language = navigator.language;
  if (!Speech?.available || !language) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const recognition = new Speech();
    // Assigning an unknown property would silently leave a cloud recognizer enabled.
    if (typeof recognition.processLocally !== "boolean") return;
    recognition.processLocally = true;
    if (!recognition.processLocally) return;
    const status = await Promise.race([
      Speech.available(pack()),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 2000);
      }),
    ]);
    if (status !== "available") return;
    recognition.lang = language;
    recognition.continuous = true;
    return recognition;
  } catch {
    // A permissions policy or a failed pack query must still allow recording.
    return;
  } finally {
    clearTimeout(timer);
  }
}

export function startLocalDictation(recognition: Recognition, track: MediaStreamTrack) {
  let finish!: (text: string) => void;
  const result = new Promise<string>((resolve) => {
    finish = resolve;
  });
  let stopping = false;
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let text = "";
  const complete = (value: string) => {
    ended = true;
    clearTimeout(timer);
    finish(value);
  };
  const abort = () => {
    if (ended) return;
    complete("");
    try {
      recognition.abort();
    } catch {
      /* Already stopped. */
    }
  };
  recognition.onresult = (event) => {
    // Each event includes earlier final results. Rebuild instead of appending duplicates.
    text = Array.from(event.results)
      .filter((item) => item.isFinal)
      .map((item) => item[0]?.transcript.trim() ?? "")
      .join(" ")
      .trim();
  };
  recognition.onerror = abort;
  // A browser that stopped listening early may have missed part of the recording.
  recognition.onend = () => complete(stopping ? text : "");
  try {
    recognition.start(track);
  } catch {
    abort();
  }
  return {
    result,
    abort,
    stop() {
      if (stopping || ended) return;
      stopping = true;
      timer = setTimeout(abort, 5000);
      try {
        recognition.stop();
      } catch {
        abort();
      }
    },
  };
}
