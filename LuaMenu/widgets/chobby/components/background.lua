Background = LCS.class{}

function Background:init(imageOverride, colorOverride, backgroundFocus, alphaSettingName, alphaSettingInvert)
	self.colorOverride = colorOverride
	if imageOverride then
		self.imageOverride = imageOverride
		self.backgroundFocus = backgroundFocus
	end
	self:Enable()

	local function onConfigurationChange(listener, key, value)
		if (not imageOverride) and key == "gameConfigName" then
			self:SetDefaultImage()
		end
		if key == alphaSettingName then
			if alphaSettingInvert then
				value = 1 - value
			end
			self:SetAlpha(value)
		end
	end
	Configuration:AddListener("OnConfigurationChange", onConfigurationChange)
end

function Background:SetDefaultImage()
	local file = Configuration.gameConfig.background.image
	self.backgroundImage.file = file
	self.backgroundFocus = Configuration.gameConfig.background.backgroundFocus
	local texInfo = gl.TextureInfo(file)
	self.width, self.height = texInfo.xsize, texInfo.ysize
	self.backgroundControl:Invalidate()
	self:Resize()
end

function Background:SetAlpha(newAlpha)
	if self.backgroundImage then
		self.backgroundImage.color[4] = newAlpha
		self.backgroundImage:Invalidate()
	end
end

function Background:SetImageOverride(imageOverride)
	self.imageOverride = imageOverride
	self.backgroundImage.file = imageOverride

	local texInfo = gl.TextureInfo(imageOverride)
	self.width, self.height = texInfo.xsize, texInfo.ysize
	self.backgroundControl:Invalidate()
end

function Background:SetBoundOverride(imageBoundOverride)
	-- Only set bounds if the image is overridden, otherwise the default image can behave weirdly.
	if self.imageOverride then
		self.imageBoundOverride = imageBoundOverride
	end
end

function Background:RemoveOverride()
	self.imageOverride = nil
	self.imageBoundOverride = nil
	self:SetDefaultImage()
end

function Background:ResizeAspectWindow(windowX, windowY, windowWidth, windowHeight)
	local backgroundControl = self.backgroundControl

	if not self.imageBoundOverride then
		return false
	end

	local imageSizeX, imageSizeY = self.width, self.height
	if not (imageSizeX and imageSizeY) then
		return false
	end
	local winSizeX, winSizeY = Spring.GetWindowGeometry()

	if winSizeX <= 0 or winSizeY <= 0 or imageSizeX <= 0 or imageSizeY <= 0 then
		return false
	end

	local imageBound = self.imageBoundOverride
	local imageWidth = imageSizeX*imageBound.width
	local imageHeight = imageSizeY*imageBound.height

	local xOffset, yOffset = 0, 0

	local imageRatio = windowWidth*imageHeight/(windowHeight*imageWidth)
	if imageRatio > 1 then
		local newWidth = windowHeight*imageWidth/imageHeight
		xOffset = (windowWidth - newWidth)/2
		windowX = windowX + xOffset
		windowWidth = newWidth
	else
		local newHeight = windowWidth*imageHeight/imageWidth
		yOffset = (windowHeight - newHeight)/2
		windowY = windowY + yOffset
		windowHeight = newHeight
	end

	imageWidth = windowWidth/imageBound.width
	imageHeight = windowHeight/imageBound.height

	local imageX = windowX - imageWidth*imageBound.x
	local imageY = windowY - imageHeight*imageBound.y

	self.backgroundImage:SetPos(imageX, imageY, imageWidth, imageHeight)
	return xOffset, yOffset, windowWidth, windowHeight
end

function Background:Resize(backgroundControl)
	backgroundControl = backgroundControl or self.backgroundControl
	if not (self.backgroundImage and self.backgroundFocus) then
		return
	end

	if self.imageBoundOverride then
		return
	end

	local width, height = self.width, self.height
	if not (width and height) then
		return
	end
	local xSize, ySize = Spring.GetWindowGeometry()

	local xFocus, yFocus = self.backgroundFocus[1], self.backgroundFocus[2]

	local p1, p2, p3, p4
	if ySize * width == xSize * height then
		p1 = 0
		p2 = 0
		p3 = 0
		p4 = 0
	elseif ySize * width > xSize * height then
		-- Screen is thinner than image.
		local padding = (xSize - width * ySize/height)
		p1 = xFocus * padding
		p2 = 0
		p3 = (1 - xFocus) * padding
		p4 = 0
	else
		-- Screen is wider than image.
		local padding = (ySize - height * xSize/width)
		p1 = 0
		p2 = yFocus * padding
		p3 = 0
		p4 = (1 - yFocus) * padding
	end
	self.backgroundImage:SetPos(p1, p2, xSize - p1 - p3, ySize - p2 - p4)
end

function Background:SetEnabled(enable)
	if enable then
		self:Enable()
	else
		self:Disable()
	end
end

function Background:Enable()
	if not self.backgroundControl then
		local imageFile
		if self.imageOverride then
			imageFile = self.imageOverride
		else
			imageFile = Configuration.gameConfig.background.image
			self.backgroundFocus = Configuration.gameConfig.background.backgroundFocus
		end
		local texInfo = gl.TextureInfo(imageFile)
		self.width, self.height = texInfo.xsize, texInfo.ysize

		self.backgroundImage = Image:New {
			x = 0,
			y = 0,
			right = 0,
			bottom = 0,
			padding = {0,0,0,0},
			margin = {0,0,0,0},
			color = self.colorOverride,
			keepAspect = false,
			file = imageFile,
		}

		self.backgroundControl = Control:New {
			x = 0,
			y = 0,
			right = 0,
			bottom = 0,
			padding = {0,0,0,0},
			margin = {0,0,0,0},
			parent = screen0,
			children = {
				self.backgroundImage
			},
			OnResize = {
				function (obj)
					self:Resize(obj)
				end
			},
		}
	end
	if not self.backgroundImage.visible then
		self.backgroundImage:Show()
	end
end

function Background:Disable()
	if self.backgroundImage and self.backgroundImage.visible then
		self.backgroundImage:Hide()
	end
end


-------------------------------------------------------------------
-- Animated, procedural menu background
--
-- The image based background above relies on gl.TextureInfo to read the
-- dimensions of the configured image for aspect-fit scaling. BAR's config
-- picks a random 4K loadscreen jpg (3820x2160, ~1MB), and reading it decodes
-- and uploads the whole texture synchronously while the lobby is being built
-- (~120ms, by far the most expensive part of building the interface).
--
-- This draws a dark, slowly drifting nebula with immediate mode gl instead.
-- It uses no textures at all, so it costs nothing at startup, and the motion
-- is slow enough to still look smooth under the lobby's throttled idle fps.
-------------------------------------------------------------------

AnimatedBackground = LCS.class{}

local AB_GRID_W, AB_GRID_H = 16, 10

-- radius (rad) is relative to the smaller screen dimension, offsets (ox, oy)
-- and orbit amplitudes (sx, sy) relative to the screen, sp is radians/second.
local AB_BLOBS = {
	{ r = 0.11, g = 0.27, b = 0.55, rad = 0.62, ox =  0.30, oy =  0.28, sx = 0.09, sy = 0.07, sp = 0.11, ph = 0.0 },
	{ r = 0.04, g = 0.31, b = 0.42, rad = 0.54, ox = -0.28, oy =  0.20, sx = 0.07, sy = 0.10, sp = 0.08, ph = 2.1 },
	{ r = 0.24, g = 0.10, b = 0.46, rad = 0.60, ox =  0.20, oy = -0.30, sx = 0.09, sy = 0.08, sp = 0.09, ph = 4.2 },
	{ r = 0.05, g = 0.15, b = 0.36, rad = 0.70, ox = -0.20, oy = -0.24, sx = 0.06, sy = 0.08, sp = 0.06, ph = 1.0 },
}
local AB_BLOB_COUNT = #AB_BLOBS

local mathCos = math.cos
local mathSin = math.sin
local mathMin = math.min
local glColor = gl.Color
local glVertex = gl.Vertex
local glBeginEnd = gl.BeginEnd
local glRect = gl.Rect
local GL_TRIANGLES = GL.TRIANGLES
local spGetTimer = Spring.GetTimer
local spDiffTimers = Spring.DiffTimers
local spGetMouseState = Spring.GetMouseState
local spGetViewSizes = Spring.GetViewSizes

function AnimatedBackground:init(alphaSettingName)
	self.brightness = 1
	self.startTime = spGetTimer()

	local function onConfigurationChange(listener, key, value)
		if key == alphaSettingName then
			self:SetAlpha(value)
		end
	end
	if alphaSettingName then
		Configuration:AddListener("OnConfigurationChange", onConfigurationChange)
		self:SetAlpha(Configuration[alphaSettingName] or 1)
	end

	self:Enable()
end

function AnimatedBackground:SetAlpha(newAlpha)
	self.brightness = tonumber(newAlpha) or 1
	self._dirty = true
end

function AnimatedBackground:DrawControl(control)
	local w, h = control.width, control.height
	if not (w and h) or w <= 0 or h <= 0 then
		w, h = spGetViewSizes()
	end
	if not (w and h) or w <= 0 or h <= 0 then
		return
	end

	local bright = self.brightness or 1
	if bright <= 0 then
		glColor(0, 0, 0, 1)
		glRect(0, 0, w, h)
		return
	end

	local t = spDiffTimers(spGetTimer(), self.startTime)
	local lastT = self._lastT
	local dirty = self._dirty or (self._lw ~= w) or (self._lh ~= h)

	-- Recompute at most ~30fps (or on resize/alpha change). Drawing still happens
	-- every frame, but the expensive per-vertex sampling is skipped when unchanged.
	if dirty or (not lastT) or (t - lastT) >= 0.033 then
		local px, py = 0, 0
		local mx, my = spGetMouseState()
		if mx then
			px = (mx / w - 0.5) * -0.04
			py = ((my or 0) / h - 0.5) * -0.04
		end

		local minDim = mathMin(w, h)
		local bx, by, brad = self._bx, self._by, self._brad
		if not bx then
			bx, by, brad = {}, {}, {}
			self._bx, self._by, self._brad = bx, by, brad
		end
		for i = 1, AB_BLOB_COUNT do
			local bl = AB_BLOBS[i]
			local a = t * bl.sp + bl.ph
			bx[i] = (0.5 + bl.ox + bl.sx * mathCos(a) + px) * w
			by[i] = (0.5 + bl.oy + bl.sy * mathSin(a) + py) * h
			brad[i] = bl.rad * minDim
		end

		-- Precompute per-vertex colors (shared vertices sampled once, not 6x).
		local cols = self._cols
		if not cols then
			cols = {}
			for iy = 0, AB_GRID_H do
				local row = {}
				for ix = 0, AB_GRID_W do
					row[ix] = {0, 0, 0}
				end
				cols[iy] = row
			end
			self._cols = cols
		end

		local cw, ch = w / AB_GRID_W, h / AB_GRID_H
		for iy = 0, AB_GRID_H do
			local y = iy * ch
			local n = iy / AB_GRID_H
			local br = 0.050 + (0.012 - 0.050) * n
			local bg = 0.062 + (0.016 - 0.062) * n
			local bb = 0.110 + (0.030 - 0.110) * n
			local row = cols[iy]
			for ix = 0, AB_GRID_W do
				local x = ix * cw
				local r, g, b = br, bg, bb
				for i = 1, AB_BLOB_COUNT do
					local dx = (x - bx[i]) / brad[i]
					local dy = (y - by[i]) / brad[i]
					local d2 = dx * dx + dy * dy
					if d2 < 1 then
						local f = 1 - d2
						f = f * f
						local bl = AB_BLOBS[i]
						r = r + f * bl.r
						g = g + f * bl.g
						b = b + f * bl.b
					end
				end
				if r > 1 then r = 1 end
				if g > 1 then g = 1 end
				if b > 1 then b = 1 end
				local c = row[ix]
				c[1], c[2], c[3] = r * bright, g * bright, b * bright
			end
		end

		self._cw, self._ch = cw, ch
		self._lastT = t
		self._lw, self._lh = w, h
		self._dirty = nil
	end

	local cols = self._cols
	local cw, ch = self._cw, self._ch
	if not (cols and cw and ch) then
		return
	end

	glColor(1, 1, 1, 1)
	glBeginEnd(GL_TRIANGLES, function()
		for iy = 0, AB_GRID_H - 1 do
			local y0, y1 = iy * ch, (iy + 1) * ch
			local row0, row1 = cols[iy], cols[iy + 1]
			for ix = 0, AB_GRID_W - 1 do
				local x0, x1 = ix * cw, (ix + 1) * cw
				local c00 = row0[ix]
				local c01 = row1[ix]
				local c11 = row1[ix + 1]
				local c10 = row0[ix + 1]

				glColor(c00[1], c00[2], c00[3], 1); glVertex(x0, y0, 0)
				glColor(c01[1], c01[2], c01[3], 1); glVertex(x0, y1, 0)
				glColor(c11[1], c11[2], c11[3], 1); glVertex(x1, y1, 0)

				glColor(c00[1], c00[2], c00[3], 1); glVertex(x0, y0, 0)
				glColor(c11[1], c11[2], c11[3], 1); glVertex(x1, y1, 0)
				glColor(c10[1], c10[2], c10[3], 1); glVertex(x1, y0, 0)
			end
		end
	end)
end

function AnimatedBackground:SetEnabled(enable)
	if enable then
		self:Enable()
	else
		self:Disable()
	end
end

function AnimatedBackground:Enable()
	if not self.control then
		self.control = Control:New {
			x = 0,
			y = 0,
			right = 0,
			bottom = 0,
			padding = {0, 0, 0, 0},
			margin = {0, 0, 0, 0},
			parent = screen0,
			drawcontrolv2 = true,
			useRTT = false,
			useDLists = false,
			DrawControl = function(obj) return self:DrawControl(obj) end,
		}
	end
	if not self.control.visible then
		self.control:Show()
	end
end

function AnimatedBackground:Disable()
	if self.control and self.control.visible then
		self.control:Hide()
	end
end
