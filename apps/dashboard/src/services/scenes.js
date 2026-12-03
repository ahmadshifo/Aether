// Member 2: groups saved frames into scenes for the Visual memory page.
// The memory saves a frame every 2 s; frames of the same scene share one description (Member 3's live memory
// copies it to similar frames). Here, frames next to each other (newest first) with the same description, objects
// and read text, and no more than SCENE_GAP_MS apart, become one scene card.

export const SCENE_GAP_MS = 30000;

// What makes two frames "the same scene" on screen: identical description, objects and read text.
function sceneKey(frame) {
  return JSON.stringify([frame.caption ?? '', [...(frame.objects ?? [])], frame.ocr_text ?? '']);
}

// True when a frame was saved without any description (no caption, objects or read text).
function undescribed(frame) {
  return !frame.caption && !(frame.objects ?? []).length && !frame.ocr_text;
}

// Frames (newest first) -> scenes (newest first): { id, frames, caption, objects, ocr_text, newest, oldest }.
// A frame without a description joins the scene next to it, so a scene shows one description, never
// "not described" beside described frames of the same view. Used by VisualMemory.jsx.
export function groupScenes(frames) {
  const scenes = [];
  for (const frame of frames) {
    const last = scenes[scenes.length - 1];
    const previous = last?.frames[last.frames.length - 1];
    const close = previous && Date.parse(previous.captured_at) - Date.parse(frame.captured_at) <= SCENE_GAP_MS;
    const lastUndescribed = last && !last.caption && !last.objects.length && !last.ocr_text;
    if (last && close && (sceneKey(last) === sceneKey(frame) || undescribed(frame) || lastUndescribed)) {
      last.frames.push(frame);
      last.oldest = frame.captured_at;
      // An undescribed scene takes the first description that joins it.
      if (lastUndescribed && !undescribed(frame)) Object.assign(last, describedBy(frame));
    } else {
      scenes.push({ id: frame.frame_id, frames: [frame], ...describedBy(frame), newest: frame.captured_at, oldest: frame.captured_at });
    }
  }
  return scenes;
}

// The description fields a scene takes from one frame.
function describedBy(frame) {
  return { caption: frame.caption, objects: frame.objects ?? [], ocr_text: frame.ocr_text ?? '' };
}

// The scene that holds a frame (for links like /memory/<frame_id>), or undefined.
export function sceneOf(scenes, frameId) {
  return scenes.find((scene) => scene.frames.some((frame) => frame.frame_id === frameId));
}
