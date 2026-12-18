@echo off
rem install.cmd — add ../cli to PATH (current session + persist to user environment)
setlocal EnableExtensions EnableDelayedExpansion

set "SKIP_PROMPTS=0"
set "LMS_PORT_ARG="

:parse_args
if "%~1"=="" goto :after_parse_args
if /I "%~1"=="-y" (
    set "SKIP_PROMPTS=1"
    shift
    goto :parse_args
)
if /I "%~1"=="--lms-port" (
    if "%~2"=="" (
        echo Error: --lms-port requires a value
        exit /b 2
    )
    set "LMS_PORT_ARG=%~2"
    shift
    shift
    goto :parse_args
)
echo %~1 | findstr /B /I "--lms-port=" >nul
if !errorlevel!==0 (
    for /f "tokens=1,* delims==" %%A in ("%~1") do set "LMS_PORT_ARG=%%B"
)
shift
goto :parse_args

:after_parse_args

rem Resolve absolute path to ../cli relative to this script
pushd "%~dp0..\cli" >nul 2>&1 || (
    echo Error: ../cli not found relative to "%~dp0"
    exit /b 1
)
set "CLI_DIR=%CD%"
popd

rem Run npm install in project root (one level up from this script)
pushd "%~dp0.." >nul 2>&1 || (
    echo Error: project root not found relative to "%~dp0"
    exit /b 1
)
echo Running npm install in "%CD%"...
call npm install --include=optional >nul 2>&1
if %errorlevel%==0 (
    echo npm install succeeded.
) else (
    echo npm install failed. You may need to run "npm install" manually in "%CD%".
)
popd

rem If already in PATH, exit
echo %PATH% | find /I "%CLI_DIR%" >nul
if %errorlevel%==0 (
    echo "%CLI_DIR%" is already in PATH.
    goto :after_path
)

rem Add to current session
set "PATH=%PATH%;%CLI_DIR%"

rem Persist to current user's environment (requires no admin for user PATH)
setx PATH "%PATH%" >nul 2>&1
if %errorlevel%==0 (
    echo Added "%CLI_DIR%" to PATH (current session and user environment).
) else (
    echo Added to current session, but failed to persist to user environment.
)

:after_path

rem Optionally set OPENAI_API_KEY permanently
if "%SKIP_PROMPTS%"=="1" (
    echo Skipping OPENAI_API_KEY prompt (-y provided).
    goto :end_api_prompt
)

echo.
set /p "OPENAI_API_KEY_INPUT=Enter OPENAI_API_KEY (leave blank or type -y to skip): "
if "%OPENAI_API_KEY_INPUT%"=="" (
    echo Skipping OPENAI_API_KEY configuration.
    goto :end_api_prompt
)
if /I "%OPENAI_API_KEY_INPUT%"=="-y" (
    echo Skipping OPENAI_API_KEY configuration.
    goto :end_api_prompt
)

rem Persist to user environment and set for current session
setx OPENAI_API_KEY "%OPENAI_API_KEY_INPUT%" >nul 2>&1
if %errorlevel%==0 (
    set "OPENAI_API_KEY=%OPENAI_API_KEY_INPUT%"
    echo OPENAI_API_KEY saved to user environment. Open a new terminal to use it everywhere.
)
goto :end_api_prompt

:end_api_prompt

rem Optionally set LM_STUDIO_BASE_URL from a custom LM Studio port
if not "%LMS_PORT_ARG%"=="" goto :set_lms_from_arg
if "%SKIP_PROMPTS%"=="1" (
    echo Skipping LM Studio port prompt (-y provided).
    goto :end_lms_prompt
)

echo.
set /p "LMS_PORT_INPUT=Enter LM Studio port (leave blank to skip, default server is 1234): "
if "%LMS_PORT_INPUT%"=="" (
    echo Skipping LM Studio base URL configuration.
    goto :end_lms_prompt
)
set "LMS_PORT_ARG=%LMS_PORT_INPUT%"

:set_lms_from_arg
for /f "delims=0123456789" %%A in ("%LMS_PORT_ARG%") do (
    echo Invalid LM Studio port "%LMS_PORT_ARG%". Expected an integer between 1 and 65535.
    goto :end_lms_prompt
)
set /a LMS_PORT_NUM=%LMS_PORT_ARG% 2>nul
if errorlevel 1 (
    echo Invalid LM Studio port "%LMS_PORT_ARG%".
    goto :end_lms_prompt
)
if %LMS_PORT_NUM% LSS 1 (
    echo Invalid LM Studio port "%LMS_PORT_ARG%". Must be between 1 and 65535.
    goto :end_lms_prompt
)
if %LMS_PORT_NUM% GTR 65535 (
    echo Invalid LM Studio port "%LMS_PORT_ARG%". Must be between 1 and 65535.
    goto :end_lms_prompt
)

set "LMS_BASE_URL=http://127.0.0.1:%LMS_PORT_NUM%/v1"
setx LM_STUDIO_BASE_URL "%LMS_BASE_URL%" >nul 2>&1
if %errorlevel%==0 (
    set "LM_STUDIO_BASE_URL=%LMS_BASE_URL%"
    echo LM_STUDIO_BASE_URL saved to user environment as "%LMS_BASE_URL%".
) else (
    echo Failed to persist LM_STUDIO_BASE_URL. Set it manually to "%LMS_BASE_URL%".
)

:end_lms_prompt