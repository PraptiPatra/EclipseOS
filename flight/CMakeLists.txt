cmake_minimum_required(VERSION 3.16)
project(eclipseos_flight CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()
add_compile_options(-Wall -Wextra)

# Shared flight library: IPC (QNX native or POSIX fallback), real-time helpers, protocol.
add_library(eclipse_common STATIC
  src/protocol.cpp
  src/rt.cpp
  src/ipc_qnx.cpp
  src/ipc_posix.cpp
  src/model.cpp
  src/fdir.cpp
  src/shield.cpp
  src/planner.cpp
  src/calibrator.cpp
  src/devfs.cpp
  src/devfs_qnx.cpp)
target_include_directories(eclipse_common PUBLIC include)
if(CMAKE_SYSTEM_NAME STREQUAL "QNX")
  # QNX: threads and message passing are in libc; BSD sockets (gateway) are in libsocket.
  target_link_libraries(eclipse_common PUBLIC socket)
else()
  find_package(Threads REQUIRED)
  target_link_libraries(eclipse_common PUBLIC Threads::Threads)
endif()

enable_testing()
add_executable(test_ipc tests/test_ipc.cpp)
target_link_libraries(test_ipc eclipse_common)
add_test(NAME ipc COMMAND test_ipc)
add_executable(test_shield tests/test_shield.cpp)
target_link_libraries(test_shield eclipse_common)
add_test(NAME shield COMMAND test_shield)

add_executable(test_devfs tests/test_devfs.cpp)
target_link_libraries(test_devfs eclipse_common)
add_test(NAME devfs COMMAND test_devfs)

add_executable(test_planner tests/test_planner.cpp)
target_link_libraries(test_planner eclipse_common)
add_test(NAME planner COMMAND test_planner)

# ---------------------------------------------------------------- onboard processes
add_executable(eclipse_shield src/apps/eclipse_shield.cpp)
target_link_libraries(eclipse_shield eclipse_common)

add_executable(test_shield_process tests/test_shield_process.cpp)
target_link_libraries(test_shield_process eclipse_common)
add_test(NAME shield_process COMMAND test_shield_process $<TARGET_FILE:eclipse_shield>)

add_executable(eclipse_core src/apps/eclipse_core.cpp)
target_link_libraries(eclipse_core eclipse_common)

add_executable(test_core_process tests/test_core_process.cpp)
target_link_libraries(test_core_process eclipse_common)
add_test(NAME core_process COMMAND test_core_process $<TARGET_FILE:eclipse_core> $<TARGET_FILE:eclipse_shield>)

add_executable(eclipse_gateway src/apps/eclipse_gateway.cpp)
target_link_libraries(eclipse_gateway eclipse_common)
add_executable(eclipse_launcher src/apps/eclipse_launcher.cpp)
target_link_libraries(eclipse_launcher eclipse_common)
add_executable(eclipse_load src/apps/eclipse_load.cpp)
target_link_libraries(eclipse_load eclipse_common)
add_executable(eclipse_layout tools/eclipse_layout.cpp)
target_link_libraries(eclipse_layout eclipse_common)

# Everything the target needs, for `cmake --install` / the QNX image scripts.
install(TARGETS eclipse_gateway eclipse_shield eclipse_core eclipse_launcher eclipse_load eclipse_layout
        test_ipc test_shield test_planner test_devfs test_shield_process test_core_process
        RUNTIME DESTINATION bin)

# The codelab's standalone example (QNX only: it uses the resource-manager library).
if(CMAKE_SYSTEM_NAME STREQUAL "QNX")
  add_executable(counter_resmgr ../codelab/counter_resmgr.cpp)
  install(TARGETS counter_resmgr RUNTIME DESTINATION bin)
endif()
