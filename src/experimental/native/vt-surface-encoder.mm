#include <node_api.h>
#include <IOSurface/IOSurface.h>
#include <VideoToolbox/VideoToolbox.h>
#include <CoreVideo/CoreVideo.h>
#include <CoreMedia/CoreMedia.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include <deque>
#include <mutex>
#include <condition_variable>
#include <thread>
#include <atomic>
#include <chrono>
#include <pthread/qos.h>
#include <sys/resource.h>

struct Fence { void* display = nullptr; void* sync = nullptr; void* wait = nullptr; void* destroy = nullptr; };
struct Frame { IOSurfaceRef surface = nullptr; int64_t index = 0; bool key = false; Fence fence{}; };
struct Token { IOSurfaceRef surface = nullptr; int64_t index = 0; int status = 0; };

struct State {
  int width = 0, height = 0, fps = 60;
  int mainQos = 0, requestedQos = 0, mainNice = 0;
  double qualityUsed = 0;
  int bitrateUsed = 0;
  std::atomic<int> workerQos{0};
  FILE* file = nullptr;
  VTCompressionSessionRef session = nullptr;
  napi_threadsafe_function notify = nullptr;
  std::deque<Frame> queue;
  std::mutex queueMutex;
  std::mutex fileMutex;
  std::condition_variable changed;
  std::thread worker;
  bool stopping = false;
  std::atomic<int> error{0};
  std::atomic<int64_t> written{0}, gpuWaitNs{0}, encodeNs{0}, outputBytes{0};
};

using Clock = std::chrono::steady_clock;
static int64_t Elapsed(Clock::time_point start) {
  return std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now() - start).count();
}
static State* current = nullptr;

static napi_value Fail(napi_env env, const char* text, int code = 0) {
  std::string msg = code ? (std::string(text) + " (" + std::to_string(code) + ")") : std::string(text);
  napi_throw_error(env, nullptr, msg.c_str());
  return nullptr;
}

static void Notify(napi_env env, napi_value callback, void*, void* data) {
  auto* token = static_cast<Token*>(data);
  if (env && callback) {
    napi_value a[2], global, out;
    napi_get_global(env, &global);
    napi_create_int64(env, token->index, &a[0]);
    napi_create_int32(env, token->status, &a[1]);
    napi_call_function(env, global, callback, 2, a, &out);
  }
  delete token;
}

static void OutputCallback(void* ref, void* source, OSStatus status, VTEncodeInfoFlags, CMSampleBufferRef sample) {
  auto* s = static_cast<State*>(ref);
  auto* token = static_cast<Token*>(source);
  if (token->surface) {
    CFRelease(token->surface);
    token->surface = nullptr;
  }
  token->status = (int)status;
  if (status == noErr && sample && CMSampleBufferDataIsReady(sample)) {
    std::lock_guard<std::mutex> lock(s->fileMutex);
    bool key = true;
    CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sample, false);
    if (attachments && CFArrayGetCount(attachments)) {
      auto attachment = (CFDictionaryRef)CFArrayGetValueAtIndex(attachments, 0);
      key = !CFDictionaryContainsKey(attachment, kCMSampleAttachmentKey_NotSync);
    }
    const unsigned char startCode[4] = {0, 0, 0, 1};
    int64_t bytesThisFrame = 0;
    if (key) {
      CMFormatDescriptionRef format = CMSampleBufferGetFormatDescription(sample);
      size_t count = 0;
      int nalLen = 0;
      OSStatus r = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, 0, nullptr, nullptr, &count, &nalLen);
      if (r == noErr) {
        for (size_t i = 0; i < count; i++) {
          const uint8_t* bytes = nullptr;
          size_t size = 0;
          r = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, i, &bytes, &size, nullptr, nullptr);
          if (r != noErr) { s->error = (int)r; break; }
          if (fwrite(startCode, 1, 4, s->file) != 4 || fwrite(bytes, 1, size, s->file) != size) {
            s->error = -2;
            break;
          }
          bytesThisFrame += 4 + (int64_t)size;
        }
      } else {
        s->error = (int)r;
      }
    }
    CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sample);
    if (block) {
      size_t totalSize = CMBlockBufferGetDataLength(block);
      char* dataPtr = nullptr;
      size_t contigLen = 0;
      std::vector<uint8_t> temp;
      const uint8_t* ptr = nullptr;
      if (CMBlockBufferGetDataPointer(block, 0, &contigLen, nullptr, &dataPtr) == noErr && contigLen == totalSize) {
        ptr = reinterpret_cast<const uint8_t*>(dataPtr);
      } else {
        temp.resize(totalSize);
        OSStatus r = CMBlockBufferCopyDataBytes(block, 0, totalSize, temp.data());
        if (r != noErr) { s->error = (int)r; }
        else ptr = temp.data();
      }
      if (ptr) {
        size_t pos = 0;
        while (pos + 4 <= totalSize) {
          uint32_t n = 0;
          memcpy(&n, ptr + pos, 4);
          n = CFSwapInt32BigToHost(n);
          pos += 4;
          if (n > totalSize - pos) { s->error = -1; break; }
          if (fwrite(startCode, 1, 4, s->file) != 4 || fwrite(ptr + pos, 1, n, s->file) != n) {
            s->error = -2;
            break;
          }
          bytesThisFrame += 4 + (int64_t)n;
          pos += n;
        }
        if (pos != totalSize && !s->error.load()) s->error = -3;
      }
    }
    s->outputBytes += bytesThisFrame;
    s->written++;
    if (s->error.load()) token->status = s->error.load();
  } else {
    if (status == noErr) token->status = -4;
    s->error = token->status;
  }
  napi_call_threadsafe_function(s->notify, token, napi_tsfn_nonblocking);
}

static void Work(State* s) {
  if (const char* value = getenv("REPLAY_ENCODER_QOS"); value && strcmp(value, "1") == 0) {
    pthread_set_qos_class_self_np(QOS_CLASS_USER_INITIATED, 0);
  }
  s->workerQos = (int)qos_class_self();

  const void* fkKeys[] = { kVTEncodeFrameOptionKey_ForceKeyFrame };
  const void* fkVals[] = { kCFBooleanTrue };
  CFDictionaryRef forceKeyProps = CFDictionaryCreate(
    kCFAllocatorDefault, fkKeys, fkVals, 1,
    &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
  );

  for (;;) {
    Frame frame;
    {
      std::unique_lock<std::mutex> lock(s->queueMutex);
      s->changed.wait(lock, [&] { return s->stopping || !s->queue.empty(); });
      if (s->queue.empty() && s->stopping) break;
      frame = std::move(s->queue.front());
      s->queue.pop_front();
    }

    int status = 0;
    auto measured = Clock::now();
    if (frame.fence.sync) {
      using Wait = uint32_t(*)(void*, void*, int, uint64_t);
      using Destroy = uint32_t(*)(void*, void*);
      const auto result = ((Wait)frame.fence.wait)(frame.fence.display, frame.fence.sync, 0, UINT64_MAX);
      ((Destroy)frame.fence.destroy)(frame.fence.display, frame.fence.sync);
      if (result != 0x30F6) status = -10000 - (int)result;
    }
    s->gpuWaitNs += Elapsed(measured);
    measured = Clock::now();

    if (status != 0) {
      if (frame.surface) CFRelease(frame.surface);
      s->error = status;
      napi_call_threadsafe_function(s->notify, new Token{nullptr, frame.index, status}, napi_tsfn_nonblocking);
      continue;
    }

    CVPixelBufferRef pixel = nullptr;
    OSStatus r = CVPixelBufferCreateWithIOSurface(kCFAllocatorDefault, frame.surface, nullptr, &pixel);
    if (r != noErr || !pixel) {
      if (frame.surface) CFRelease(frame.surface);
      s->error = (int)r;
      napi_call_threadsafe_function(s->notify, new Token{nullptr, frame.index, (int)r}, napi_tsfn_nonblocking);
      continue;
    }
    CVBufferSetAttachment(pixel, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    CVBufferSetAttachment(pixel, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    CVBufferSetAttachment(pixel, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_sRGB, kCVAttachmentMode_ShouldPropagate);

    auto* token = new Token{frame.surface, frame.index, 0};
    VTEncodeInfoFlags flags = 0;
    r = VTCompressionSessionEncodeFrame(
      s->session,
      pixel,
      CMTimeMake(frame.index, s->fps),
      CMTimeMake(1, s->fps),
      frame.key ? forceKeyProps : nullptr,
      token,
      &flags
    );
    CVPixelBufferRelease(pixel);
    s->encodeNs += Elapsed(measured);

    if (r != noErr) {
      if (token->surface) CFRelease(token->surface);
      token->surface = nullptr;
      token->status = (int)r;
      s->error = (int)r;
      napi_call_threadsafe_function(s->notify, token, napi_tsfn_nonblocking);
    }
  }

  CFRelease(forceKeyProps);
  VTCompressionSessionCompleteFrames(s->session, kCMTimeInvalid);
}

static napi_value Open(napi_env env, napi_callback_info info) {
  size_t argc = 6;
  napi_value a[6];
  napi_get_cb_info(env, info, &argc, a, nullptr, nullptr);
  if (argc != 6 || current) return Fail(env, "Expected width,height,fps,bitrate,path,callback with no encoder open");

  auto* s = new State;
  int32_t defaultBitrate = 20000000;
  napi_get_value_int32(env, a[0], &s->width);
  napi_get_value_int32(env, a[1], &s->height);
  napi_get_value_int32(env, a[2], &s->fps);
  napi_get_value_int32(env, a[3], &defaultBitrate);
  s->mainQos = (int)qos_class_self();
  s->mainNice = getpriority(PRIO_PROCESS, 0);
  if (const char* value = getenv("REPLAY_ENCODER_QOS"); value && strcmp(value, "1") == 0) {
    s->requestedQos = pthread_set_qos_class_self_np(QOS_CLASS_USER_INITIATED, 0);
  }
  if (s->width <= 0 || s->height <= 0 || s->fps <= 0) {
    delete s;
    return Fail(env, "Invalid encoder size or fps");
  }

  size_t length = 0;
  napi_get_value_string_utf8(env, a[4], nullptr, 0, &length);
  std::vector<char> path(length + 1);
  napi_get_value_string_utf8(env, a[4], path.data(), path.size(), &length);
  s->file = fopen(path.data(), "wb");
  if (!s->file) {
    delete s;
    return Fail(env, "Cannot open output file");
  }
  setvbuf(s->file, nullptr, _IOFBF, 1 << 20);

  const void* specKeys[] = { kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder };
  const void* specVals[] = { kCFBooleanTrue };
  CFDictionaryRef spec = CFDictionaryCreate(
    kCFAllocatorDefault, specKeys, specVals, 1,
    &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
  );
  OSStatus code = VTCompressionSessionCreate(
    kCFAllocatorDefault, s->width, s->height, kCMVideoCodecType_H264,
    spec, nullptr, nullptr, OutputCallback, s, &s->session
  );
  CFRelease(spec);

  auto setProp = [&](CFStringRef key, CFTypeRef val) {
    if (code == noErr) code = VTSessionSetProperty(s->session, key, val);
  };
  auto setInt = [&](CFStringRef key, int val) {
    CFNumberRef n = CFNumberCreate(kCFAllocatorDefault, kCFNumberIntType, &val);
    setProp(key, n);
    CFRelease(n);
  };

  if (code == noErr) {
    setProp(kVTCompressionPropertyKey_RealTime, kCFBooleanFalse);
    setProp(kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
    setProp(kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_High_AutoLevel);
    setProp(kVTCompressionPropertyKey_ColorPrimaries, kCVImageBufferColorPrimaries_ITU_R_709_2);
    setProp(kVTCompressionPropertyKey_YCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_709_2);
    setProp(kVTCompressionPropertyKey_TransferFunction, kCVImageBufferTransferFunction_sRGB);
    setInt(kVTCompressionPropertyKey_ExpectedFrameRate, s->fps);
    setInt(kVTCompressionPropertyKey_MaxKeyFrameInterval, s->fps * 2);

    // Prefer constant-quality VBR (Apple Silicon HW supports Quality property cleanly)
    double reqQuality = 0.85;
    if (const char* q = getenv("REPLAY_VT_QUALITY"); q && *q) reqQuality = atof(q);
    int reqBitrate = 0;
    if (const char* b = getenv("REPLAY_VT_BITRATE"); b && *b) reqBitrate = atoi(b);

    if (reqBitrate > 0) {
      setInt(kVTCompressionPropertyKey_AverageBitRate, reqBitrate);
      s->bitrateUsed = reqBitrate;
    } else {
      float qf = (float)reqQuality;
      CFNumberRef qNum = CFNumberCreate(kCFAllocatorDefault, kCFNumberFloatType, &qf);
      OSStatus qr = VTSessionSetProperty(s->session, kVTCompressionPropertyKey_Quality, qNum);
      CFRelease(qNum);
      if (qr == noErr) {
        s->qualityUsed = reqQuality;
      } else {
        int fallbackBitrate = defaultBitrate > 25000000 ? defaultBitrate : 25000000;
        setInt(kVTCompressionPropertyKey_AverageBitRate, fallbackBitrate);
        s->bitrateUsed = fallbackBitrate;
      }
    }
  }
  if (code == noErr) code = VTCompressionSessionPrepareToEncodeFrames(s->session);
  if (code != noErr) {
    if (s->session) { VTCompressionSessionInvalidate(s->session); CFRelease(s->session); }
    fclose(s->file);
    delete s;
    return Fail(env, "VideoToolbox initialization failed", (int)code);
  }

  if (const char* value = getenv("REPLAY_MAIN_INTERACTIVE"); value && strcmp(value, "1") == 0) {
    pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
  }

  napi_value label;
  napi_create_string_utf8(env, "vt-surface-encoder", NAPI_AUTO_LENGTH, &label);
  auto status = napi_create_threadsafe_function(env, a[5], nullptr, label, 0, 1, nullptr, nullptr, nullptr, Notify, &s->notify);
  if (status != napi_ok) {
    VTCompressionSessionInvalidate(s->session);
    CFRelease(s->session);
    fclose(s->file);
    delete s;
    return Fail(env, "Cannot create completion callback");
  }

  current = s;
  s->worker = std::thread(Work, s);
  napi_value out;
  napi_get_undefined(env, &out);
  return out;
}

static napi_value Encode(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value a[4];
  napi_get_cb_info(env, info, &argc, a, nullptr, nullptr);
  if (argc < 2 || !current) return Fail(env, "Encoder is not open or arguments missing");

  bool isBuffer = false;
  napi_is_buffer(env, a[0], &isBuffer);
  void* data = nullptr;
  size_t length = 0;
  if (!isBuffer || napi_get_buffer_info(env, a[0], &data, &length) != napi_ok || length != sizeof(IOSurfaceRef)) {
    return Fail(env, "Expected process-local IOSurface pointer");
  }
  IOSurfaceRef surface = nullptr;
  memcpy(&surface, data, sizeof(surface));
  if (!surface || IOSurfaceGetPlaneCount(surface) != 2 ||
      IOSurfaceGetWidth(surface) != (size_t)current->width ||
      IOSurfaceGetHeight(surface) != (size_t)current->height) {
    return Fail(env, "VideoToolbox surface encoder requires standard 2-plane NV12 IOSurface");
  }

  int64_t index = 0;
  bool key = false;
  napi_get_value_int64(env, a[1], &index);
  if (argc > 2) napi_get_value_bool(env, a[2], &key);
  if (index < 0) return Fail(env, "Negative frame index");

  Fence fence{};
  if (argc > 3) {
    bool fBuf = false;
    napi_is_buffer(env, a[3], &fBuf);
    void* fData = nullptr;
    size_t fLen = 0;
    if (!fBuf || napi_get_buffer_info(env, a[3], &fData, &fLen) != napi_ok || fLen != sizeof(Fence)) {
      return Fail(env, "Invalid GPU fence");
    }
    memcpy(&fence, fData, sizeof(fence));
    if (!fence.display || !fence.sync || !fence.wait || !fence.destroy) {
      return Fail(env, "Incomplete GPU fence");
    }
  }

  {
    std::lock_guard<std::mutex> lock(current->queueMutex);
    if (current->queue.size() >= 256) return Fail(env, "Native VT encoder queue full");
    CFRetain(surface);
    current->queue.push_back({surface, index, key, fence});
  }
  current->changed.notify_one();
  napi_value out;
  napi_get_undefined(env, &out);
  return out;
}

static napi_value Close(napi_env env, napi_callback_info) {
  if (!current) {
    napi_value out;
    napi_get_undefined(env, &out);
    return out;
  }
  auto* s = current;
  current = nullptr;
  {
    std::lock_guard<std::mutex> lock(s->queueMutex);
    s->stopping = true;
  }
  s->changed.notify_one();
  s->worker.join();
  VTCompressionSessionInvalidate(s->session);
  CFRelease(s->session);
  fclose(s->file);
  int error = s->error.load();
  int64_t written = s->written.load();
  napi_release_threadsafe_function(s->notify, napi_tsfn_release);
  delete s;
  if (error) return Fail(env, "Native VideoToolbox encoding failed", error);
  napi_value out;
  napi_create_int64(env, written, &out);
  return out;
}

static napi_value Stats(napi_env env, napi_callback_info) {
  napi_value out;
  napi_create_object(env, &out);
  if (!current) return out;
  for (auto item : {
    std::pair<const char*, double>{"gpuWaitMs", current->gpuWaitNs.load() / 1e6},
    std::pair<const char*, double>{"encodeMs", current->encodeNs.load() / 1e6},
    std::pair<const char*, double>{"outputBytes", (double)current->outputBytes.load()},
    std::pair<const char*, double>{"quality", current->qualityUsed},
    std::pair<const char*, double>{"bitrate", (double)current->bitrateUsed},
    std::pair<const char*, double>{"mainQos", (double)current->mainQos},
    std::pair<const char*, double>{"workerQos", (double)current->workerQos.load()},
    std::pair<const char*, double>{"qosRequestStatus", (double)current->requestedQos},
    std::pair<const char*, double>{"mainNice", (double)current->mainNice},
    std::pair<const char*, double>{"hardwareVT", 1.0},
  }) {
    napi_value val;
    napi_create_double(env, item.second, &val);
    napi_set_named_property(env, out, item.first, val);
  }
  return out;
}

static napi_value Init(napi_env env, napi_value exports) {
  for (auto item : {
    std::pair<const char*, napi_callback>{"open", Open},
    std::pair<const char*, napi_callback>{"encode", Encode},
    std::pair<const char*, napi_callback>{"close", Close},
    std::pair<const char*, napi_callback>{"stats", Stats},
  }) {
    napi_value fn;
    napi_create_function(env, item.first, NAPI_AUTO_LENGTH, item.second, nullptr, &fn);
    napi_set_named_property(env, exports, item.first, fn);
  }
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
