# onyx_client — the DLL injected into Roblox.
#
# Built separately from the node addon: it must not link node, N-API, or any
# CRT it doesn't own, and it must be a plain x64 DLL.
#
#   cmake -B build -A x64 && cmake --build build --config Release
#
# Output: build/Release/onyx_client.dll — copy next to onyx_core.node.

cmake_minimum_required(VERSION 3.20)
project(onyx_client CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_library(onyx_client SHARED onyx_client.cc)

target_include_directories(onyx_client PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})

target_compile_definitions(onyx_client PRIVATE
  ONYX_CLIENT_VERSION="0.1.0"
  UNICODE
  _UNICODE
  NOMINMAX
  WIN32_LEAN_AND_MEAN
)

# Static CRT: the injected module must not depend on a redistributable that may
# or may not be present inside the host process.
set_property(TARGET onyx_client PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

target_link_libraries(onyx_client PRIVATE kernel32)
