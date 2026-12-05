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

include(FetchContent)

# Vendored Luau VM + compiler. Pinned for reproducible builds; no runtime
# download, no version offsets, no dependency on the host.
set(LUAU_BUILD_CLI OFF CACHE BOOL "" FORCE)
set(LUAU_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(LUAU_BUILD_WEB OFF CACHE BOOL "" FORCE)
set(LUAU_EXTERN_C OFF CACHE BOOL "" FORCE)

FetchContent_Declare(
  luau
  GIT_REPOSITORY https://github.com/luau-lang/luau.git
  GIT_TAG 0.749
  GIT_SHALLOW TRUE
)
FetchContent_MakeAvailable(luau)

add_library(onyx_client SHARED
  onyx_client.cc
  executor.cpp
)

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
if(TARGET Luau.VM)
  set_property(TARGET Luau.VM PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
endif()
if(TARGET Luau.Compiler)
  set_property(TARGET Luau.Compiler PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
endif()
if(TARGET Luau.Ast)
  set_property(TARGET Luau.Ast PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
endif()
if(TARGET Luau.Common)
  set_property(TARGET Luau.Common PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
endif()
if(TARGET Luau.CodeGen)
  set_property(TARGET Luau.CodeGen PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
endif()

target_link_libraries(onyx_client PRIVATE
  Luau.Compiler
  Luau.VM
  kernel32
)
