import CoreAudio
import Foundation

func emit(_ object: [String: Any], code: Int32 = 0) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{\"ok\":false}".utf8)
  FileHandle.standardOutput.write(data + Data("\n".utf8))
  exit(code)
}

func fail(_ error: String) -> Never {
  emit(["ok": false, "error": error], code: 1)
}

func globalAddress(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
}

func processObjects() -> [AudioObjectID]? {
  var address = globalAddress(kAudioHardwarePropertyProcessObjectList)
  var size: UInt32 = 0
  let system = AudioObjectID(kAudioObjectSystemObject)
  guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr else { return nil }
  var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &ids) == noErr else { return nil }
  return ids
}

func scalar<T: BinaryInteger>(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector, _ initial: T) -> T? {
  var address = globalAddress(selector)
  var result = initial
  var size = UInt32(MemoryLayout<T>.size)
  let status = withUnsafeMutablePointer(to: &result) { AudioObjectGetPropertyData(id, &address, 0, nil, &size, $0) }
  return status == noErr ? result : nil
}

func bundleID(_ id: AudioObjectID) -> String? {
  var address = globalAddress(kAudioProcessPropertyBundleID)
  var size = UInt32(MemoryLayout<CFString?>.size)
  var value: CFString? = nil
  let status = withUnsafeMutablePointer(to: &value) { AudioObjectGetPropertyData(id, &address, 0, nil, &size, $0) }
  guard status == noErr else { return nil }
  return (value as String?) ?? ""
}

func micInUse(excluding: Set<pid_t>) -> Never {
  guard let processes = processObjects() else { fail("process_list_unavailable") }
  var active = Set<String>()
  for process in processes {
    guard let running = scalar(process, kAudioProcessPropertyIsRunningInput, UInt32(0)) else { fail("process_state_unavailable") }
    guard running == 1 else { continue }
    guard let pid = scalar(process, kAudioProcessPropertyPID, pid_t(0)), let bundle = bundleID(process) else { fail("process_state_unavailable") }
    if excluding.contains(pid) { continue }
    active.insert(bundle.isEmpty ? "pid:\(pid)" : bundle)
  }
  emit(["ok": true, "activeBundleIds": active.sorted()])
}

let args = Array(CommandLine.arguments.dropFirst())
switch args.first {
case "--version":
  emit(["ok": true, "version": "1.0.0"])
case "mic-in-use":
  var excluded: Set<pid_t> = [getpid()]
  var index = 1
  while index < args.count {
    guard args[index] == "--exclude-pid", index + 1 < args.count, let pid = pid_t(args[index + 1]) else { fail("invalid_arguments") }
    excluded.insert(pid)
    index += 2
  }
  micInUse(excluding: excluded)
default:
  fail("unknown_command")
}
