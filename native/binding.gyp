{
  "targets": [
    {
      "target_name": "onyx_core",
      "sources": ["src/onyx_core.cc"],
      "include_dirs": ["<!@(node -p \"require('node-addon-api').include\")"],
      "defines": ["NAPI_DISABLE_CPP_EXCEPTIONS", "UNICODE", "_UNICODE"],
      "msvs_settings": {
        "VCCLCompilerTool": { "ExceptionHandling": 1 }
      },
      "conditions": [
        ["OS=='win'", { "libraries": ["-lpsapi", "-ladvapi32"] }]
      ]
    }
  ]
}
