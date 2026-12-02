(() => {
  'use strict';

  const byId = id => document.getElementById(id);
  const statuses = { new: 'New', in_review: 'In review', responded: 'Responded', archived: 'Archived' };
  const mailStatuses = new Map([['pending', 'Pending'], ['sent', 'Sent'], ['failed', 'Failed']]);
  const dateFormat = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  const projectForm = byId('project-form');
  const projectField = name => projectForm.elements.namedItem(name);
  const textFields = ['id', 't', 'cat', 'loc', 'desc', 'co', 'yr', 'area', 'scope', 'st'];
  const listFields = ['tags', 'kw'];
  const fileInput = byId('project-image-input');
  const maxImageBytes = 8 * 1024 * 1024;
  const maxImages = 32;

  let signedIn = false;
  let sessionRevision = 0;
  let enquiryPage = 1;
  let enquiryRequest = 0;
  let selectedEnquiry;
  let categories = [];
  let projects = [];
  let projectRequest = 0;
  let projectsReady = false;
  let editor;

  function feedback(id, message, state = '') {
    const target = byId(id);
    target.textContent = message;
    target.dataset.state = state;
    target.hidden = !message;
  }

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function shortDate(value) {
    const date = new Date(value);
    return value && Number.isFinite(date.getTime()) ? dateFormat.format(date) : '—';
  }

  async function api(path, method = 'GET', data) {
    const revision = sessionRevision;
    const options = { method, cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' } };
    if (data !== undefined) {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(data);
    }

    const response = await fetch(path, options).catch(() => {
      throw new Error('Could not connect to the server. Try again.');
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      if (response.status === 401 && signedIn && revision === sessionRevision) showLogin(true, 'Your session ended. Sign in again.');
      throw new Error(result?.error || `Request failed (HTTP ${response.status}).`);
    }
    return result;
  }

  function showLogin(configured, message = '') {
    signedIn = false;
    sessionRevision++;
    enquiryRequest++;
    projectRequest++;
    projects = [];
    projectsReady = false;
    clearEnquiry();
    closeEditor();
    byId('enquiry-list').replaceChildren();
    byId('project-list').replaceChildren();
    byId('dashboard').hidden = true;
    byId('logout').hidden = true;
    byId('login').hidden = false;
    byId('login-form').hidden = !configured;
    byId('setup').hidden = configured;
    byId('password').value = '';
    feedback('app-status', '');
    feedback('login-status', message, 'error');
    if (message && configured) byId('password').focus();
  }

  function showDashboard() {
    signedIn = true;
    sessionRevision++;
    byId('login').hidden = true;
    byId('dashboard').hidden = false;
    byId('logout').hidden = false;
    byId('password').value = '';
    feedback('app-status', '');
    feedback('login-status', '');
    enquiryPage = 1;
    showPane('enquiries');
  }

  function showPane(name) {
    for (const pane of ['enquiries', 'portfolio']) {
      byId(pane).hidden = pane !== name;
      const navigation = byId(`show-${pane}`);
      if (pane === name) navigation.setAttribute('aria-current', 'page');
      else navigation.removeAttribute('aria-current');
    }
    if (name === 'enquiries') loadEnquiries();
    else if (!projectsReady) loadProjects();
  }

  function listItem({ title, subtitle, badge, type, selected, onSelect }) {
    const item = element('li');
    const button = element('button', undefined, 'list-item');
    button.type = 'button';
    button.setAttribute('aria-pressed', String(selected));
    button.addEventListener('click', () => onSelect(button));
    const info = element('span');
    info.append(element('strong', title), element('small', subtitle));
    const label = element('em', badge);
    label.dataset.type = type;
    button.append(info, label);
    item.append(button);
    return item;
  }

  function chooseRow(button, headings) {
    const list = button.closest('ul');
    list.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-pressed', 'true');
    if (matchMedia('(max-width: 760px)').matches) headings.focus();
  }

  function clearEnquiry() {
    selectedEnquiry = undefined;
    byId('enquiry-detail').hidden = true;
    byId('enquiry-placeholder').hidden = false;
    byId('enquiry-detail-heading').textContent = 'Enquiry details';
    byId('enquiry-facts').replaceChildren();
    byId('notification-actions').hidden = true;
    byId('enquiry-brief').textContent = '';
    byId('enquiry-sketch-sizes').textContent = '';
    byId('enquiry-sketch-image').removeAttribute('src');
    byId('enquiry-sketch-link').removeAttribute('href');
  }

  function displayEnquiry(enquiry) {
    selectedEnquiry = enquiry;
    byId('enquiry-detail-heading').textContent = enquiry.name;
    byId('enquiry-placeholder').hidden = true;
    byId('enquiry-detail').hidden = false;
    byId('enquiry-brief').textContent = enquiry.message || 'No brief provided.';
    byId('enquiry-new-status').value = enquiry.status;

    const facts = [
      ['Contact', enquiry.contact], ['Received', shortDate(enquiry.receivedAt)],
      ['Project type', enquiry.projectType], ['Plot size', enquiry.plotSize], ['City', enquiry.city],
    ];
    const mailStatus = mailStatuses.get(enquiry.mailStatus);
    if (mailStatus) facts.push(['Email notification', mailStatus]);
    byId('notification-actions').hidden = enquiry.mailStatus !== 'failed';
    byId('enquiry-facts').replaceChildren(...facts.map(([label, value]) => {
      const pair = element('div');
      pair.append(element('dt', label), element('dd', value || '—'));
      return pair;
    }));

    const image = byId('enquiry-sketch-image');
    const link = byId('enquiry-sketch-link');
    byId('enquiry-sketch').hidden = !enquiry.sketchSizes && !enquiry.hasSketch;
    byId('enquiry-sketch-sizes').textContent = enquiry.sketchSizes || '';
    image.hidden = link.hidden = !enquiry.hasSketch;
    if (enquiry.hasSketch) {
      const path = `/api/admin/enquiries/${encodeURIComponent(enquiry.id)}/sketch`;
      image.src = link.href = path;
      link.download = `plot-sketch-${enquiry.id}.png`;
    } else {
      image.removeAttribute('src');
      link.removeAttribute('href');
    }
  }

  function renderEnquiries(items) {
    const list = byId('enquiry-list');
    list.replaceChildren(...items.map(enquiry => listItem({
      title: enquiry.name,
      subtitle: [enquiry.projectType, shortDate(enquiry.receivedAt)].filter(Boolean).join(' · '),
      badge: statuses[enquiry.status] ?? enquiry.status,
      type: enquiry.status,
      selected: selectedEnquiry?.id === enquiry.id,
      onSelect(button) {
        displayEnquiry(enquiry);
        chooseRow(button, byId('enquiry-detail-heading'));
      },
    })));
    if (!items.length) list.append(element('li', 'No enquiries for this status.', 'empty'));
  }

  async function loadEnquiries() {
    const version = ++enquiryRequest;
    const params = new URLSearchParams({ page: String(enquiryPage) });
    const filter = byId('enquiry-filter').value;
    if (filter) params.set('status', filter);
    feedback('enquiry-status', 'Loading enquiries…');
    try {
      const { items, total, page, pageSize } = await api(`/api/admin/enquiries?${params}`);
      if (version !== enquiryRequest) return;
      const finalPage = Math.max(1, Math.ceil(total / pageSize));
      if (page > finalPage) {
        enquiryPage = finalPage;
        return loadEnquiries();
      }
      enquiryPage = page;
      renderEnquiries(items);
      if (selectedEnquiry) {
        const current = items.find(item => item.id === selectedEnquiry.id);
        if (current) displayEnquiry(current);
        else clearEnquiry();
      }
      byId('enquiry-pager').hidden = finalPage === 1;
      byId('enquiry-page').textContent = `Page ${page} of ${finalPage}`;
      byId('enquiry-prev').disabled = page <= 1;
      byId('enquiry-next').disabled = page >= finalPage;
      feedback('enquiry-status', '');
    } catch (error) {
      if (version === enquiryRequest) feedback('enquiry-status', error.message, 'error');
    }
  }

  function changeEnquiryPage(page) {
    enquiryPage = page;
    clearEnquiry();
    loadEnquiries();
  }

  function renderProjects() {
    const search = byId('project-search').value.trim().toLowerCase();
    const visible = projects.filter(project => [project.t, project.loc, project.cat, project.id].join(' ').toLowerCase().includes(search));
    const list = byId('project-list');
    list.replaceChildren(...visible.map(project => listItem({
      title: project.t,
      subtitle: [project.cat, project.loc].filter(Boolean).join(' · '),
      badge: project.published ? 'Published' : 'Draft',
      type: project.published ? 'published' : 'draft',
      selected: editor?.project.id === project.id && !editor.isNew,
      onSelect(button) {
        openEditor(project);
        chooseRow(button, byId('project-heading'));
      },
    })));
    if (!visible.length) list.append(element('li', search ? 'No matching projects.' : 'No projects yet.', 'empty'));
  }

  async function loadProjects() {
    const version = ++projectRequest;
    byId('new-project').disabled = true;
    feedback('portfolio-status', 'Loading projects…');
    try {
      const [records, catalogue] = await Promise.all([api('/api/admin/projects'), api('/api/categories')]);
      if (version !== projectRequest) return;
      projects = records;
      categories = catalogue.categories;
      projectsReady = true;
      renderProjects();
      byId('new-project').disabled = false;
      feedback('portfolio-status', '');
    } catch (error) {
      if (version === projectRequest) feedback('portfolio-status', error.message, 'error');
    }
  }

  function closeEditor() {
    editor = undefined;
    projectForm.reset();
    projectForm.hidden = true;
    byId('project-heading').textContent = 'Project editor';
    byId('project-placeholder').hidden = false;
    byId('project-images').replaceChildren();
    feedback('project-status', '');
    feedback('image-status', '');
  }

  function openEditor(project = {}) {
    const isNew = !project.id;
    editor = {
      project,
      isNew,
      images: (project.img || []).map((image, index) => ({ image, alt: project.alt?.[index] || '' })),
      uploading: false,
      saving: false,
    };
    projectForm.reset();
    projectForm.hidden = false;
    byId('project-placeholder').hidden = true;
    byId('project-heading').textContent = isNew ? 'New project' : project.t;
    byId('project-more').open = false;
    const select = projectField('cat');
    select.replaceChildren(new Option('Select category', ''), ...categories.map(category => new Option(category, category)));
    if (project.cat && !categories.includes(project.cat)) select.add(new Option(project.cat, project.cat));
    for (const key of textFields) projectField(key).value = project[key] || '';
    for (const key of listFields) projectField(key).value = (project[key] || []).join('\n');
    projectField('id').readOnly = !isNew;
    projectField('uu').checked = Boolean(project.uu);
    projectField('published').checked = Boolean(project.published);
    feedback('project-status', '');
    feedback('image-status', '');
    renderImages();
    setEditorBusy();
  }

  function setEditorBusy() {
    const busy = Boolean(editor?.saving || editor?.uploading);
    projectForm.querySelector('[type="submit"]').disabled = busy;
    fileInput.disabled = busy;
  }

  function renderImages() {
    const list = byId('project-images');
    const template = byId('image-row');
    if (!editor.images.length) {
      list.replaceChildren(element('li', 'Add at least one project image.', 'empty'));
      return;
    }
    list.replaceChildren(...editor.images.map(({ image, alt }, index, images) => {
      const row = template.content.firstElementChild.cloneNode(true);
      const [stem] = image;
      row.querySelector('img').src = `/img/s/${encodeURIComponent(stem)}.webp`;
      row.querySelector('.asset-name').textContent = index === 0 ? `Cover · ${stem}` : stem;
      const input = row.querySelector('.asset-alt');
      input.value = alt;
      input.addEventListener('input', () => { images[index].alt = input.value; });
      const up = row.querySelector('.move-up');
      up.disabled = index === 0;
      up.addEventListener('click', () => moveImage(index, index - 1));
      const down = row.querySelector('.move-down');
      down.disabled = index === images.length - 1;
      down.addEventListener('click', () => moveImage(index, index + 1));
      row.querySelector('.remove-image').addEventListener('click', () => {
        editor.images.splice(index, 1);
        renderImages();
      });
      return row;
    }));
  }

  function moveImage(from, to) {
    const images = editor.images;
    [images[from], images[to]] = [images[to], images[from]];
    renderImages();
    byId('project-images').children[to].querySelector('.asset-alt').focus();
  }

  function fileData(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',', 2)[1]);
      reader.onerror = () => reject(new Error('The file could not be read.'));
      reader.readAsDataURL(file);
    });
  }

  async function addImages() {
    const current = editor;
    const files = Array.from(fileInput.files);
    fileInput.value = '';
    if (!current || !files.length) return;
    const problems = [];
    current.uploading = true;
    setEditorBusy();
    feedback('image-status', 'Uploading images…');
    for (const file of files) {
      if (editor !== current) return;
      if (current.images.length >= maxImages) {
        problems.push('A project can have at most 32 images.');
        break;
      }
      try {
        if (file.size > maxImageBytes) throw new Error('File exceeds 8 MiB.');
        const data = await fileData(file);
        if (editor !== current) return;
        const { image } = await api('/api/admin/media', 'POST', { data });
        if (editor !== current) return;
        current.images.push({ image, alt: '' });
        renderImages();
      } catch (error) {
        problems.push(`${file.name}: ${error.message}`);
      }
    }
    if (editor === current) {
      current.uploading = false;
      setEditorBusy();
      feedback('image-status', problems.length ? problems.join('\n') : 'Images added.', problems.length ? 'error' : 'success');
    }
  }

  async function saveProject(event) {
    event.preventDefault();
    const current = editor;
    if (!current || current.saving || current.uploading) return;
    if (!current.images.length) {
      feedback('project-status', 'Add at least one image before saving.', 'error');
      fileInput.focus();
      return;
    }

    const values = { ...current.project };
    for (const key of textFields) values[key] = projectField(key).value.trim();
    for (const key of listFields) values[key] = projectField(key).value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
    values.uu = projectField('uu').checked;
    values.published = projectField('published').checked;
    values.img = current.images.map(({ image }) => image);
    values.alt = current.images.map(({ alt }) => alt.trim());

    current.saving = true;
    setEditorBusy();
    feedback('project-status', 'Saving project…');
    try {
      const target = current.isNew ? '/api/admin/projects' : `/api/admin/projects/${encodeURIComponent(current.project.id)}`;
      await api(target, current.isNew ? 'POST' : 'PUT', values);
      if (!signedIn) return;
      if (current.isNew) projects.push(values);
      else projects = projects.map(project => project.id === values.id ? values : project);
      if (editor === current) {
        current.project = values;
        current.isNew = false;
        projectField('id').readOnly = true;
        byId('project-heading').textContent = values.t;
        feedback('project-status', values.published ? 'Project saved and published.' : 'Draft saved.', 'success');
      }
      renderProjects();
    } catch (error) {
      if (editor === current) feedback('project-status', error.message, 'error');
    } finally {
      current.saving = false;
      setEditorBusy();
    }
  }

  byId('login-form').addEventListener('submit', async event => {
    event.preventDefault();
    const submit = event.currentTarget.querySelector('[type="submit"]');
    submit.disabled = true;
    feedback('login-status', 'Signing in…');
    try {
      await api('/api/admin/login', 'POST', { password: byId('password').value });
      showDashboard();
      byId('show-enquiries').focus();
    } catch (error) {
      feedback('login-status', error.message, 'error');
      byId('password').select();
    } finally {
      submit.disabled = false;
    }
  });

  byId('logout').addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await api('/api/admin/logout', 'POST', {});
      showLogin(true);
      byId('password').focus();
    } catch (error) {
      if (signedIn) feedback('app-status', error.message, 'error');
    } finally {
      button.disabled = false;
    }
  });

  byId('show-enquiries').addEventListener('click', () => showPane('enquiries'));
  byId('show-portfolio').addEventListener('click', () => showPane('portfolio'));
  byId('enquiry-filter').addEventListener('change', () => changeEnquiryPage(1));
  byId('enquiry-prev').addEventListener('click', () => changeEnquiryPage(enquiryPage - 1));
  byId('enquiry-next').addEventListener('click', () => changeEnquiryPage(enquiryPage + 1));
  byId('enquiry-sketch-image').addEventListener('error', event => { event.currentTarget.hidden = true; });

  byId('retry-notification').addEventListener('click', async event => {
    const enquiry = selectedEnquiry;
    if (enquiry?.mailStatus !== 'failed') return;
    const button = event.currentTarget;
    button.disabled = true;
    feedback('enquiry-status', 'Queuing email…');
    try {
      await api(`/api/admin/enquiries/${encodeURIComponent(enquiry.id)}/retry-notification`, 'POST', {});
      if (!signedIn) return;
      await loadEnquiries();
      if (signedIn && byId('enquiry-status').hidden) feedback('enquiry-status', 'Email queued for delivery.', 'success');
    } catch (error) {
      if (signedIn) feedback('enquiry-status', error.message, 'error');
    } finally {
      button.disabled = false;
    }
  });

  byId('enquiry-status-form').addEventListener('submit', async event => {
    event.preventDefault();
    const enquiry = selectedEnquiry;
    if (!enquiry) return;
    const status = byId('enquiry-new-status').value;
    const button = event.currentTarget.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api(`/api/admin/enquiries/${encodeURIComponent(enquiry.id)}`, 'PATCH', { status });
      enquiry.status = status;
      await loadEnquiries();
      if (signedIn && byId('enquiry-status').hidden) feedback('enquiry-status', 'Status saved.', 'success');
    } catch (error) {
      if (signedIn) feedback('enquiry-status', error.message, 'error');
    } finally {
      button.disabled = false;
    }
  });

  byId('project-search').addEventListener('input', renderProjects);
  byId('new-project').addEventListener('click', () => {
    openEditor();
    renderProjects();
    projectField('t').focus();
  });
  byId('cancel-project').addEventListener('click', () => {
    closeEditor();
    renderProjects();
    byId('new-project').focus();
  });
  fileInput.addEventListener('change', addImages);
  projectForm.addEventListener('submit', saveProject);

  api('/api/admin/session').then(({ authenticated, configured }) => {
    if (authenticated) showDashboard();
    else showLogin(configured);
  }).catch(error => feedback('app-status', error.message, 'error'));
})();
