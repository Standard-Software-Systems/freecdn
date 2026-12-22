document.querySelectorAll('[data-copy]').forEach(button => {
    button.addEventListener('click', async () => {
        const status = button.parentElement.querySelector('.copy-status')
        try {
            await navigator.clipboard.writeText(button.dataset.copy)
            status.textContent = 'Copied.'
        } catch {
            status.textContent = 'Could not copy from this browser.'
        }
    })
})

document.querySelectorAll('form[data-confirm]').forEach(form => {
    form.addEventListener('submit', event => {
        if (!window.confirm(form.dataset.confirm)) event.preventDefault()
    })
})

document.querySelectorAll('form[data-upload]').forEach(form => {
    form.addEventListener('submit', event => {
        event.preventDefault()
        const progress = form.querySelector('progress')
        const status = form.querySelector('[role="status"]')
        const button = form.querySelector('button')
        const data = new FormData(form)
        const request = new XMLHttpRequest()
        progress.hidden = false
        progress.removeAttribute('value')
        button.disabled = true
        status.textContent = 'Uploading…'

        function failed(message) {
            button.disabled = false
            progress.hidden = true
            status.textContent = message
        }

        request.upload.addEventListener('progress', event => {
            if (event.lengthComputable) progress.value = 100 * event.loaded / event.total
        })
        request.upload.addEventListener('load', () => {
            progress.removeAttribute('value')
            status.textContent = 'Validating and saving…'
        })
        request.addEventListener('error', () => failed('Connection interrupted. Try again.'))
        request.addEventListener('load', () => {
            if (request.status >= 200 && request.status < 300) {
                window.location.assign(request.responseURL)
                return
            }
            const page = new DOMParser().parseFromString(request.responseText, 'text/html')
            failed(page.querySelector('.item2')?.textContent || 'The upload could not be completed.')
        })
        request.open('POST', form.action)
        request.send(data)
    })
})

const gallery = document.querySelector('[data-gallery]')
const viewer = document.querySelector('.album-viewer')
if (gallery && viewer) {
    const links = () => [...gallery.querySelectorAll('a[data-view]')]
    let selected = 0

    function show(offset) {
        const photos = links()
        selected = (offset + photos.length) % photos.length
        const link = photos[selected]
        const image = viewer.querySelector('img')
        image.src = link.href
        image.alt = link.querySelector('img').alt
        viewer.querySelector('[role="status"]').textContent = `${selected + 1} / ${photos.length}`
    }

    gallery.addEventListener('click', event => {
        const link = event.target.closest('a[data-view]')
        if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        show(links().indexOf(link))
        viewer.showModal()
    })
    viewer.querySelectorAll('[data-step]').forEach(button => {
        button.addEventListener('click', () => show(selected + Number(button.dataset.step)))
    })
    viewer.addEventListener('keydown', event => {
        if (event.key === 'ArrowLeft') show(selected - 1)
        if (event.key === 'ArrowRight') show(selected + 1)
    })
}

const order = document.querySelector('#album-order')
if (gallery && order) {
    gallery.addEventListener('click', event => {
        const button = event.target.closest('[data-move]')
        if (!button) return
        const card = button.closest('[data-photo]')
        const earlier = button.dataset.move === '-1'
        const neighbor = earlier ? card.previousElementSibling : card.nextElementSibling
        if (!neighbor) return
        gallery.insertBefore(earlier ? card : neighbor, earlier ? neighbor : card)
        order.elements.order.value = [...gallery.children].map(item => item.dataset.photo).join(',')
        button.focus()
        order.querySelector('[role="status"]').textContent = 'Order changed. Save to keep it.'
    })
}

const embedded = document.querySelector('#myImg')
if (embedded) {
    const modal = document.querySelector('#myModal')
    embedded.addEventListener('click', () => {
        modal.style.display = 'block'
        modal.querySelector('#img01').src = embedded.src
        modal.querySelector('#caption').textContent = embedded.alt
    })
    modal.querySelector('.close').addEventListener('click', () => { modal.style.display = 'none' })
}
