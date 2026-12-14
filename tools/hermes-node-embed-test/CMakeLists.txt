# Copyright (c) Tzvetan Mikov.
#
# This source code is licensed under the MIT license found in the
# LICENSE file in the root directory of this source tree.

add_hermes_tool(hermes-node-embed-test
  hermes-node-embed-test.cpp
  LINK_LIBS
    hermesNodeRuntime
)

# The test host catches jsi::JSIError from evaluateJavaScript.
target_compile_options(hermes-node-embed-test PRIVATE -fexceptions)

target_include_directories(hermes-node-embed-test PRIVATE
  ${PROJECT_SOURCE_DIR}/hermes/API
  ${PROJECT_SOURCE_DIR}/hermes/public
)

if(APPLE)
  target_link_libraries(hermes-node-embed-test -force_load hermesNapi)
elseif(MSVC)
  target_link_libraries(hermes-node-embed-test hermesNapi)
  target_link_options(hermes-node-embed-test PRIVATE /WHOLEARCHIVE:hermesNapi)
else()
  target_link_libraries(hermes-node-embed-test
    -Wl,--whole-archive
    hermesNapi
    -Wl,--no-whole-archive
  )
endif()

# The same host without the source-to-bytecode compiler, as hermes-node is
# linked into an app that ships its own Hermes (utils/build-apple-embed-lib.sh):
# compile_stub.cpp is an object of the executable, so its
# hermes_compile_to_bytecode is the one the linker takes and hermesNapiCompile
# is not pulled from its archive. vm.Script and whatever else compiles source
# throws here, which is what test/embed/embed-no-compiler.js is for.
add_hermes_tool(hermes-node-embed-nocompile-test
  hermes-node-embed-test.cpp
  ${PROJECT_SOURCE_DIR}/lib/runtime/compile_stub.cpp
  LINK_LIBS
    hermesNodeRuntime
)
target_compile_options(hermes-node-embed-nocompile-test PRIVATE -fexceptions)
target_include_directories(hermes-node-embed-nocompile-test PRIVATE
  ${PROJECT_SOURCE_DIR}/hermes/API
  ${PROJECT_SOURCE_DIR}/hermes/public
  ${PROJECT_SOURCE_DIR}/hermes/include
)
if(APPLE)
  target_link_libraries(hermes-node-embed-nocompile-test -force_load hermesNapi)
elseif(MSVC)
  target_link_libraries(hermes-node-embed-nocompile-test hermesNapi)
  target_link_options(hermes-node-embed-nocompile-test PRIVATE
    /WHOLEARCHIVE:hermesNapi)
else()
  target_link_libraries(hermes-node-embed-nocompile-test
    -Wl,--whole-archive
    hermesNapi
    -Wl,--no-whole-archive
  )
endif()
